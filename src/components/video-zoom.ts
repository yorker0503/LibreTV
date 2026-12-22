import type Artplayer from 'artplayer';
import type { Setting } from 'artplayer';

const labels = {
  auto: '自动去黑边',
  original: '原始比例',
  width: '适应宽度',
  fill: '铺满屏幕',
  manual: '手动缩放',
};
type Mode = keyof typeof labels;
const presets: Mode[] = ['auto', 'original', 'width', 'fill'];
const storageKey = 'libretv:video-zoom:v1';
const sampleHeight = 96;
const limit = (scale: number) => Math.max(1, Math.min(2.5, scale));

function readChoice(): { mode: Mode; scale: number } {
  try {
    const choice = JSON.parse(localStorage.getItem(storageKey) || 'null');
    if (typeof choice?.mode === 'string' && Object.hasOwn(labels, choice.mode) && Number.isFinite(choice.scale)) {
      return { mode: choice.mode, scale: limit(choice.scale) };
    }
  } catch { /* 隐私模式或旧记录不可用 */ }
  return { mode: 'auto', scale: 1 };
}

// 先按原比例完整显示。自动模式仅裁掉确认过的上下黑边，铺满模式才允许裁到画面。
export function zoomScale(mode: Mode, boxRatio: number, videoRatio: number, bar: number, manual: number) {
  if (mode === 'manual') return limit(manual);
  if (mode === 'original' || !(boxRatio > 0 && videoRatio > 0)) return 1;
  if (boxRatio < 1 && videoRatio > 1) return 1;
  const width = Math.max(1, boxRatio / videoRatio);
  // 铺满时留出半行取样误差，避免上下各剩一条细黑线。
  const inset = mode === 'fill' && bar > 0 ? bar + 0.5 / sampleHeight : bar;
  const height = Math.max(1, videoRatio / boxRatio) / (1 - 2 * inset);
  if (mode === 'width') return limit(width);
  return limit(mode === 'fill' ? Math.max(width, height) : Math.min(width, height));
}

// 画面只在本地缩小取样。暗场不做判断，边缘容许少量台标和文字。
export function measureBar({ data, width, height }: Pick<ImageData, 'data' | 'width' | 'height'>) {
  const rowLight = (y: number, checkSides = false) => {
    let count = 0;
    let sides = 0;
    for (let x = 0, i = y * width * 4; x < width; x++, i += 4) {
      if (Math.max(data[i], data[i + 1], data[i + 2]) <= 27) continue;
      count++;
      if (x < width * 0.18 || x > width * 0.82) sides++;
    }
    // 只在中间出现的亮字通常是贴在黑边上的字幕或片头文字。
    if (checkSides && sides < width * 0.07) return 0;
    return count / width;
  };
  if ([0.35, 0.5, 0.65].every(p => rowLight(Math.floor(height * p)) < 0.25)) return null;
  const edge = (start: number, direction: number) => {
    for (let n = 0; n < height / 4; n++) {
      const row = start + n * direction;
      if (rowLight(row, true) > 0.12 && rowLight(row + direction, true) > 0.2) return n;
    }
    return null;
  };
  const top = edge(0, 1);
  const bottom = edge(height - 1, -1);
  if (top === null || bottom === null) return null;
  if (Math.abs(top - bottom) > height * 0.04 || Math.min(top, bottom) < height * 0.04) return 0;
  return Math.min(top, bottom) / height;
}

// 仅支持原生视频全屏的设备会绕开网页样式，保留该入口并优先使用网页全屏。
export function needsWebFullscreen() {
  const doc = document as Document & { webkitFullscreenEnabled?: boolean };
  return !doc.fullscreenEnabled && !doc.webkitFullscreenEnabled &&
    'webkitEnterFullscreen' in HTMLVideoElement.prototype;
}

export function attachVideoZoom(art: Artplayer, cancelPress: () => void) {
  const { $player: player, $video: video } = art.template;
  const choice = readChoice();
  const persist = () => {
    try { localStorage.setItem(storageKey, JSON.stringify(choice)); } catch { /* 仍可在当前页面使用 */ }
  };
  let bar = 0;
  let candidate: number | null = null;
  let nextSample = 0;
  let blocked = false;
  let scale = 1;
  // 放大后容器若能滚动，浏览器聚焦控件时会把整条控制栏带离底边。
  player.style.overflow = CSS.supports('overflow', 'clip') ? 'clip' : 'hidden';
  video.style.touchAction = 'pan-y';

  function apply() {
    const box = player.clientWidth / player.clientHeight;
    const ratio = video.videoWidth / video.videoHeight;
    scale = art.aspectRatio === 'default' && Number.isFinite(box) && Number.isFinite(ratio)
      ? zoomScale(choice.mode, box, ratio, bar, choice.scale) : 1;
    video.style.scale = scale === 1 ? '' : String(scale);
    const manual = art.setting.find('video-zoom-range');
    if (manual?.$range) {
      manual.$range.value = String(Math.round(scale * 100));
      manual.tooltip = manual.$range.value + '%';
    }
  }

  // 连续两帧一致才更新。正常播放降低采样频率，拖动、切集或切到全屏时重新检查。
  const canvas = document.createElement('canvas');
  canvas.width = 128;
  canvas.height = sampleHeight;
  const ctx = canvas.getContext('2d', { willReadFrequently: true });
  function sample() {
    if (!ctx || blocked || video.readyState < 2 || document.hidden || video.seeking ||
        performance.now() < nextSample ||
        (choice.mode !== 'auto' && choice.mode !== 'fill') ||
        (choice.mode === 'auto' && player.clientWidth * video.videoHeight <= player.clientHeight * video.videoWidth)) return;
    nextSample = performance.now() + 900;
    try {
      ctx.drawImage(video, 0, 0, canvas.width, canvas.height);
      const value = measureBar(ctx.getImageData(0, 0, canvas.width, canvas.height));
      if (value === null) return;
      if (candidate !== null && Math.abs(candidate - value) <= 0.02) {
        bar = Math.min(candidate, value);
        nextSample = performance.now() + 20000;
        apply();
      }
      candidate = value;
    } catch {
      // 跨域等限制可能阻止读取像素，此时保留手动缩放和适应宽度。
      blocked = true;
    }
  }
  function refresh() {
    nextSample = 0;
    apply();
    sample();
  }
  function resetFrame() {
    bar = 0;
    candidate = null;
    if (blocked) canvas.width = 128;
    blocked = false;
    apply();
  }

  const percent = () => Math.round(scale * 100) + '%';
  function select(mode: Mode, value = 1) {
    if (art.aspectRatio !== 'default') art.aspectRatio = 'default';
    choice.mode = mode;
    choice.scale = limit(value);
    refresh();
    if (mode === 'manual' && !pinch) {
      for (const preset of presets) {
        const item = art.setting.find('video-zoom-' + preset);
        if (item) {
          item.default = false;
          item.$item?.classList.remove('art-current');
        }
      }
    }
    if (!pinch) {
      const menu = art.setting.find('video-zoom');
      if (menu) menu.tooltip = mode === 'manual' ? percent() : labels[mode];
    }
  }
  const zoomSetting: Setting = {
    name: 'video-zoom', html: '画面缩放', width: 250,
    tooltip: choice.mode === 'manual' ? Math.round(choice.scale * 100) + '%' : labels[choice.mode],
    selector: [
      ...presets.map(mode => ({
        name: 'video-zoom-' + mode, html: labels[mode], value: mode, default: choice.mode === mode,
      })),
      {
        name: 'video-zoom-range', html: '手动', tooltip: '100%', range: [100, 100, 250, 1],
        mounted(_, item) {
          item.$range.setAttribute('aria-label', '手动缩放百分比');
          apply();
        },
        onChange(item) {
          select('manual', item.$range!.valueAsNumber / 100);
          return percent();
        },
        onRange() { persist(); return percent(); },
      },
    ],
    onSelect(item) {
      select(item.value);
      persist();
      art.setting.show = false;
      art.notice.show = labels[choice.mode] + ' · ' + percent();
      return labels[choice.mode];
    },
  };
  art.setting.add(zoomSetting);

  if (needsWebFullscreen()) {
    art.setting.add({
      name: 'native-display', html: '系统全屏', tooltip: '原始画面',
      onClick() {
        art.setting.show = false;
        if (art.fullscreenWeb) art.fullscreenWeb = false;
        art.fullscreen = true;
        return '原始画面';
      },
    });
  }

  // 网页全屏会把播放器移入 body，监听播放器本身，保证双指缩放时不会误触快进或长按。
  let pinch: { distance: number; scale: number } | null = null;
  const distance = (t: TouchList) => Math.hypot(t[0].clientX - t[1].clientX, t[0].clientY - t[1].clientY);
  function touchStart(event: TouchEvent) {
    if (event.touches.length !== 2 || art.setting.show) return;
    if (Array.from(event.touches).some(t => (t.target as Element).closest?.('.art-controls, .art-settings, .art-progress'))) return;
    cancelPress();
    pinch = { distance: Math.max(1, distance(event.touches)), scale };
    event.preventDefault();
    event.stopPropagation();
  }
  function touchMove(event: TouchEvent) {
    if (!pinch) return;
    event.preventDefault();
    event.stopPropagation();
    if (event.touches.length !== 2) return;
    select('manual', pinch.scale * distance(event.touches) / pinch.distance);
    art.notice.show = '画面缩放 · ' + percent();
  }
  function touchEnd(event: TouchEvent) {
    if (!pinch) return;
    if (event.cancelable) event.preventDefault();
    if (!event.touches.length || event.type === 'touchcancel') {
      pinch = null;
      if (choice.mode === 'manual') select('manual', choice.scale);
      persist();
    }
  }
  const capture = { capture: true, passive: false };
  player.addEventListener('touchstart', touchStart, capture);
  player.addEventListener('touchmove', touchMove, capture);
  player.addEventListener('touchend', touchEnd, capture);
  player.addEventListener('touchcancel', touchEnd, capture);

  // 只在手机网页全屏期间使用刘海两侧的空间，控制条保留安全边距。
  const viewport = document.querySelector<HTMLMetaElement>('meta[name="viewport"]');
  let originalViewport: string | undefined;
  function webScreen(active: boolean) {
    video.style.touchAction = active ? 'none' : 'pan-y';
    if (active && viewport && needsWebFullscreen() && originalViewport === undefined) {
      originalViewport = viewport.content;
      viewport.content = originalViewport.replace(/,?\s*viewport-fit=[^,]+/i, '') + ', viewport-fit=cover';
      player.style.height = '100dvh';
      player.style.setProperty('--art-settings-max-height', 'calc(100% - var(--art-control-height) - env(safe-area-inset-bottom) - 6px)');
      art.template.$bottom.style.padding = '0 max(12px, env(safe-area-inset-right)) env(safe-area-inset-bottom) max(12px, env(safe-area-inset-left))';
      art.template.$setting.style.right = 'max(12px, env(safe-area-inset-right))';
      art.template.$setting.style.bottom = 'calc(var(--art-control-height) + env(safe-area-inset-bottom))';
    } else if (!active && viewport && originalViewport !== undefined) {
      viewport.content = originalViewport;
      originalViewport = undefined;
      art.template.$bottom.style.padding = '';
      art.template.$setting.style.right = '';
      art.template.$setting.style.bottom = '';
    }
  }
  art.on('fullscreenWeb', webScreen);
  art.on('aspectRatio', apply);
  art.on('video:loadedmetadata', resetFrame);
  art.on('video:loadeddata', refresh);
  art.on('video:seeked', refresh);
  art.on('video:timeupdate', sample);
  video.addEventListener('resize', refresh);
  const observer = new ResizeObserver(refresh);
  observer.observe(player);
  return () => {
    webScreen(false);
    observer.disconnect();
    video.removeEventListener('resize', refresh);
    player.removeEventListener('touchstart', touchStart, true);
    player.removeEventListener('touchmove', touchMove, true);
    player.removeEventListener('touchend', touchEnd, true);
    player.removeEventListener('touchcancel', touchEnd, true);
  };
}

