import { describe, expect, it } from 'vitest';
import { measureBar, zoomScale } from './video-zoom';

const phone = 1280 / 591;
const film = 16 / 9;
const bar = 12 / 96;

// 生成带可选黑边、角标及字幕的低分辨率取样，不需要真实视频或浏览器。
function sample(top: number, bottom = top, text = false, dark = false) {
  const width = 128, height = 96;
  const data = new Uint8ClampedArray(width * height * 4);
  for (let y = 0; y < height; y++) {
    for (let x = 0; x < width; x++) {
      const picture = !dark && y >= top && y < height - bottom;
      const caption = text && (x < 8 || (y > 87 && y < 91 && x > 26 && x < 102));
      data[4 * (y * width + x)] = picture || caption ? 170 : 5;
    }
  }
  return measureBar({ data, width, height });
}

describe('宽银幕黑边识别', () => {
  it('上下黑边各占八分之一，允许少量台标及字幕', () => {
    expect(sample(12, 12, true)).toBe(bar);
  });
  it('普通视频、细边和不对称暗区保持原貌', () => {
    expect(sample(0)).toBe(0);
    expect(sample(2)).toBe(0);
    expect(sample(6, 16)).toBe(0);
  });
  it('纯黑转场和异常宽的暗区不参与判断', () => {
    expect(sample(0, 0, false, true)).toBeNull();
    expect(sample(26)).toBeNull();
  });
});

describe('播放器等比缩放', () => {
  const zoom = (mode: Parameters<typeof zoomScale>[0], size = bar) =>
    zoomScale(mode, phone, film, size, 1.45);
  it('样图自动模式刚好填满左右，保持有效画面完整', () => {
    expect(zoom('auto') * 591 * film).toBeCloseTo(1280);
    expect(zoom('auto') * (1 - 2 * bar)).toBeLessThan(1);
  });
  it('自动模式在没有黑边时不裁正常画面，浅黑边只去除可用部分', () => {
    expect(zoom('auto', 0)).toBe(1);
    expect(zoom('auto', 0.05)).toBeCloseTo(1 / 0.9);
    expect(zoomScale('auto', phone, 2.39, 0, 1)).toBe(1);
  });
  it('用户可选择完整原片、强制适宽或铺满', () => {
    expect(zoom('original')).toBe(1);
    expect(zoom('width', 0)).toBeCloseTo(1.218, 2);
    expect(zoom('fill') * (1 - 2 * bar)).toBeGreaterThanOrEqual(1);
    expect(zoom('fill')).toBeCloseTo(1.35, 2);
    expect(zoomScale('fill', phone, 2.39, 0, 1)).toBeCloseTo(2.39 / phone);
  });
  it('横屏视频切到竖屏不自动放大，普通内嵌播放器仍能看全', () => {
    expect(zoomScale('auto', 9 / 16, film, bar, 1)).toBe(1);
    expect(zoomScale('fill', 9 / 16, film, bar, 1)).toBe(1);
    expect(zoomScale('auto', film, film, bar, 1)).toBe(1);
  });
  it('手动缩放独立于画面尺寸且限制范围', () => {
    expect(zoom('manual')).toBe(1.45);
    expect(zoomScale('manual', phone, film, 0, 0.2)).toBe(1);
    expect(zoomScale('manual', phone, film, 0, 5)).toBe(2.5);
  });
});
