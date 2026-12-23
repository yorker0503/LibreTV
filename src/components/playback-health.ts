import { describeHlsError, type PlaybackRecovery, type RecoveryDecision } from '@/lib/playback-recovery';

const storageKey = 'libretv:episode-failures:v1';
const ttl = 10 * 60_000;
type Failure = { key: string; message: string; until: number };
let recent: Failure[] | undefined;

// 仅在本标签页记住最近失败的集数，避免一个失效地址影响整站或其他影片。
export function playbackFailures(): Failure[] {
  if (!recent) {
    try {
      const data = JSON.parse(sessionStorage.getItem(storageKey) || '[]');
      if (Array.isArray(data)) recent = data.slice(-40);
    } catch { /* 无痕模式下只用内存 */ }
  }
  const now = Date.now();
  recent = (recent ?? []).filter((r) => typeof r?.key === 'string' &&
    typeof r.message === 'string' && r.until > now && r.until <= now + ttl);
  return recent;
}

export function updatePlaybackFailure(key?: string, message?: string) {
  if (!key || key.includes('/') || key.includes('?')) return;
  const list = playbackFailures();
  const next = list.filter((item) => item.key !== key);
  if (message) next.push({ key, message, until: Date.now() + ttl });
  else if (next.length === list.length) return;
  recent = next.slice(-40);
  try {
    if (recent.length) sessionStorage.setItem(storageKey, JSON.stringify(recent));
    else sessionStorage.removeItem(storageKey);
  } catch { /* 不影响实际播放 */ }
  if (typeof window !== 'undefined') window.dispatchEvent(new Event(storageKey));
}

// 失败可能恰好发生在用户打开面板之后，过期也需要即时移除红点。
export function observeFailures(refresh: () => void) {
  window.addEventListener(storageKey, refresh);
  return () => window.removeEventListener(storageKey, refresh);
}

export function routeError(detail: string, status: number) {
  if (status >= 400) return `HTTP ${status}`;
  if (/timeout/i.test(detail)) return '超时';
  if (/parsing/i.test(detail)) return '清单格式异常';
  if (/LoadError$/.test(detail)) return '未读到响应';
  return '';
}

export function decideRecovery(recovery: PlaybackRecovery, type: string, detail: string,
  proxy: boolean, status: number): RecoveryDecision {
  // 直连可能拿到 HTML 错误页，仍给同源代理一次机会。
  if (!proxy && detail === 'manifestParsingError') return recovery.onFatal('networkError', 'manifestLoadError');
  // 代理明确拒绝或资源不存在时，重复请求同一份清单只会延长黑屏。
  if (proxy && (status === 401 || (/^(manifest|level)LoadError$/.test(detail) &&
    [400, 403, 404, 410, 444, 451].includes(status)))) {
    return { action: 'switch-source', reason: status === 401 ? '请检查登录状态' : '请尝试其他来源' };
  }
  return recovery.onFatal(type, detail);
}

export function playbackMessage(type: string, detail: string, status: number, proxy: boolean,
  directError: string, reason: string) {
  const error = routeError(detail, status);
  const routes = [proxy && directError ? '直连 ' + directError : '',
    error ? (proxy ? '代理 ' : '直连 ') + error : ''].filter(Boolean);
  const message = routes.join('，') || reason;
  return `${describeHlsError(type, detail)}：${message}${proxy && status === 401 ? '，请检查登录状态' : ''}`;
}

export type PlaylistStatus = 'checking' | 'ready' | 'unknown' | 'failed';
export interface PlaylistCheck {
  status: PlaylistStatus;
  label: string;
}

// 只通过同源代理读取本集的主清单和首个子清单，不请求分片、密钥或任意站内路径。
export async function checkPlaylist(url: string, signal: AbortSignal): Promise<PlaylistCheck> {
  const unknown: PlaylistCheck = { status: 'unknown', label: '播放待验证' };
  if (!/^https?:\/\/[^?#]+\.m3u8(?:[?#]|$)/i.test(url) || signal.aborted) return unknown;
  const controller = new AbortController();
  const cancel = () => controller.abort();
  signal.addEventListener('abort', cancel, { once: true });
  const timeout = setTimeout(cancel, 6500);
  try {
    let path = '/api/proxy?url=' + encodeURIComponent(url);
    for (let depth = 0; depth < 2; depth++) {
      const res = await fetch(path, {
        signal: controller.signal, mode: 'same-origin', redirect: 'error', cache: 'no-store',
      });
      if (!res.ok || !/mpegurl/i.test(res.headers.get('content-type') || '')) {
        await res.body?.cancel();
        if (res.status === 401) return { status: 'unknown', label: '请检查登录状态' };
        if (res.ok) return unknown;
        return { status: 'failed', label: `代理清单 HTTP ${res.status}，直连待验证` };
      }
      // Pages 对原清单有 2 MB 限制，改写后只需读到首个分片地址即可。
      const reader = res.body?.getReader();
      if (!reader) return unknown;
      const decoder = new TextDecoder();
      let text = '';
      try {
        while (text.length < 128 * 1024) {
          const { done, value } = await reader.read();
          if (done) { text += decoder.decode(); break; }
          text += decoder.decode(value, { stream: true });
          if (/^\/api\/proxy\?url=.+\r?\n/m.test(text)) break;
        }
      } finally {
        await reader.cancel();
      }
      if (!text.trimStart().startsWith('#EXTM3U')) break;
      const lines = text.split(/\r?\n/).map((line) => line.trim());
      const uri = lines.find((line) => line && !line.startsWith('#'));
      if (!uri?.startsWith('/api/proxy?url=')) break;
      if (lines.some((line) => line.startsWith('#EXTINF:'))) {
        return { status: 'ready', label: '本集播放清单正常' };
      }
      if (!lines.some((line) => line.startsWith('#EXT-X-STREAM-INF:'))) break;
      path = uri;
    }
    return { status: 'unknown', label: '清单内容待确认' };
  } catch {
    if (signal.aborted) return unknown;
    return { status: 'unknown', label: controller.signal.aborted ? '清单检测超时' : '清单检测未完成' };
  } finally {
    clearTimeout(timeout);
    signal.removeEventListener('abort', cancel);
  }
}

