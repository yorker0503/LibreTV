import { afterEach, describe, expect, it, vi } from 'vitest';
import { PlaybackRecovery } from '@/lib/playback-recovery';
import { checkPlaylist, decideRecovery, playbackFailures, playbackMessage, routeError, updatePlaybackFailure } from './playback-health';

afterEach(() => {
  vi.useRealTimers();
  vi.unstubAllGlobals();
  for (const f of playbackFailures()) updatePlaybackFailure(f.key);
});

describe('按集记录播放结果', () => {
  it('失败只影响同一来源、影片、集数，成功播放后只清除对应记录', () => {
    updatePlaybackFailure('a:22:0', '直连失败');
    updatePlaybackFailure('a:22:0', '直连和代理失败');
    updatePlaybackFailure('b:22:0', '分片失败');
    updatePlaybackFailure('a:22:1', '解码失败');
    updatePlaybackFailure('a:23:0', '清单失败');
    expect(playbackFailures()).toHaveLength(4);
    expect(playbackFailures()[0].message).toBe('直连和代理失败');
    updatePlaybackFailure('a:22:0');
    expect(playbackFailures().map((x) => x.key)).toEqual(['b:22:0', 'a:22:1', 'a:23:0']);
  });

  it('禁用存储时仍在内存保留 10 分钟，不保存直链', () => {
    vi.useFakeTimers();
    vi.stubGlobal('sessionStorage', { setItem() { throw new Error('禁用存储'); } });
    updatePlaybackFailure('a:https://example.org/video?key=1:0', '清单失败');
    updatePlaybackFailure('a:22:0', '清单失败');
    vi.advanceTimersByTime(599_999);
    expect(playbackFailures().map((x) => x.key)).toEqual(['a:22:0']);
    vi.advanceTimersByTime(1);
    expect(playbackFailures()).toHaveLength(0);
  });
});

describe('清单重试和提示', () => {
  const decide = (proxy: boolean, status: number, detail = 'manifestLoadError') =>
    decideRecovery(new PlaybackRecovery(), 'networkError', detail, proxy, status).action;

  it('直连失败仍允许尝试代理，代理明确拒绝时停止重复请求', () => {
    for (const status of [400, 403, 404, 410, 444, 451]) {
      expect(decide(false, status)).toBe('retry');
      expect(decide(true, status)).toBe('switch-source');
    }
    expect(decide(false, 200, 'manifestParsingError')).toBe('retry');
    expect(decide(true, 200, 'manifestParsingError')).toBe('switch-source');
  });

  it('限流、超时、短时网关错误和单个分片失败仍有重试机会', () => {
    for (const status of [0, 429, 502, 503, 504]) expect(decide(true, status)).toBe('retry');
    expect(decide(true, 404, 'fragLoadError')).toBe('retry');
  });

  it('不从零状态码推断跨域、拒绝或网络封锁', () => {
    const direct = routeError('manifestLoadError', 0);
    expect(playbackMessage('networkError', 'manifestLoadError', 444, true, direct, '网络错误'))
      .toBe('播放列表加载失败：直连 未读到响应，代理 HTTP 444');
    expect(playbackMessage('networkError', 'manifestLoadError', 401, true, direct, ''))
      .toContain('请检查登录状态');
  });
});

const root = 'https://video.example.org/1/index.m3u8';
const child = '/api/proxy?url=' + encodeURIComponent('https://video.example.org/2/main.m3u8');
const playlist = (text: string) => new Response(text, { headers: { 'Content-Type': 'application/vnd.apple.mpegurl' } });
const probe = () => checkPlaylist(root, new AbortController().signal);

describe('本集播放清单探测', () => {
  it('通过 Pages 检查主清单和子清单，不请求分片或密钥', async () => {
    const fetch = vi.fn().mockResolvedValueOnce(playlist('#EXTM3U\n#EXT-X-STREAM-INF:BANDWIDTH=800000\n' + child + '\n'))
      .mockResolvedValueOnce(playlist('#EXTM3U\r\n#EXT-X-KEY:METHOD=AES-128,URI="key"\r\n#EXTINF:5,\r\n/api/proxy?url=segment.ts\r\n'));
    vi.stubGlobal('fetch', fetch);
    expect((await probe()).status).toBe('ready');
    expect(fetch.mock.calls.map((c) => c[0])).toEqual(['/api/proxy?url=' + encodeURIComponent(root), child]);
  });

  it('详情正常也不能把拒绝、登录失效、假清单或无分片的来源显示为正常', async () => {
    const fetch = vi.fn().mockResolvedValueOnce(new Response(null, { status: 444 }))
      .mockResolvedValueOnce(new Response(null, { status: 401 }))
      .mockResolvedValueOnce(playlist('<html></html>'))
      .mockResolvedValueOnce(playlist('#EXTM3U\n#EXTINF:8,\n#EXT-X-ENDLIST'))
      .mockResolvedValueOnce(playlist('#EXTM3U\n#EXT-X-STREAM-INF:BANDWIDTH=1\n/api/auth'));
    vi.stubGlobal('fetch', fetch);
    expect((await probe()).status).toBe('failed');
    for (let i = 0; i < 4; i++) expect((await probe()).status).toBe('unknown');
    expect(fetch).toHaveBeenCalledTimes(5);
  });

  it('跳过整部视频文件，关闭面板中止在途请求', async () => {
    const fetch = vi.fn((_path, { signal }) => new Promise((_resolve, reject) =>
      signal.addEventListener('abort', () => reject(new Error('中止')))));
    vi.stubGlobal('fetch', fetch);
    const controller = new AbortController();
    await checkPlaylist('https://video.example.org/1.mp4', controller.signal);
    const pending = checkPlaylist(root, controller.signal);
    controller.abort();
    expect((await pending).status).toBe('unknown');
    await checkPlaylist(root, controller.signal);
    expect(fetch).toHaveBeenCalledTimes(1);
  });
});

