import { describe, expect, it } from 'vitest';
import { CommandQueue, DoubleTap, contentRect, videoUV } from './cameraInput';

describe('encoded video coordinates', () => {
  // 容器不从页面原点开始，防止计算 UV 时遗漏元素相对视口的偏移。
  const box = { left: 20, top: 40, width: 800, height: 800 };
  it('undoes centered horizontal cover cropping, regardless of resolution', () => {
    const rect = contentRect(box, 1920, 1080, 'cover')!;
    expect(rect).toEqual(contentRect(box, 1280, 720, 'cover'));
    expect(videoUV(rect, { x: 20, y: 440 })?.u).toBeCloseTo(0.21875);
    expect(videoUV(rect, { x: 420, y: 440 })).toEqual({ u: 0.5, v: 0.5 });
  });
  it('handles vertical cropping and ignores letterbox and pillarbox taps', () => {
    expect(videoUV(contentRect(box, 400, 800, 'cover')!, { x: 420, y: 40 })).toEqual({ u: 0.5, v: 0.25 });
    expect(videoUV(contentRect(box, 1600, 900, 'contain')!, { x: 420, y: 60 })).toBeUndefined();
    expect(videoUV(contentRect(box, 900, 1600, 'contain')!, { x: 22, y: 400 })).toBeUndefined();
    expect(contentRect(box, 0, 0, 'cover')).toBeUndefined();
  });
});

describe('double tap', () => {
  const point = { x: 100, y: 200 };
  it.each(['mouse', 'touch'])('recognizes one pair with jitter: %s', kind => {
    const taps = new DoubleTap();
    taps.begin(point, kind, 0);
    expect(taps.end(point, 90)).toBe(false);
    taps.begin(point, kind, 155);
    expect(taps.dragOrigin({ x: 102, y: 201 }, point)).toBeUndefined();
    expect(taps.end(point, 240)).toBe(true);
    taps.begin(point, kind, 290);
    expect(taps.end(point, 300)).toBe(false);
  });
  it('rejects drag, cancel/multitouch, long press, timeout and distant taps', () => {
    const taps = new DoubleTap();
    const far = { x: 175, y: 200 };
    taps.begin(point, 'touch', 10);
    expect(taps.dragOrigin(far, { x: 102, y: 200 })).toEqual(point);
    expect(taps.end(point, 60)).toBe(false);
    taps.begin(point, 'touch', 90);
    expect(taps.end(point, 120)).toBe(false);
    taps.cancel();
    taps.begin(point, 'touch', 130);
    expect(taps.end(point, 145)).toBe(false);
    taps.begin(far, 'touch', 175);
    expect(taps.end(far, 195)).toBe(false);
    taps.begin(far, 'touch', 800);
    expect(taps.end(far, 810)).toBe(false);
    taps.begin(far, 'touch', 820);
    expect(taps.end(far, 1220)).toBe(false);
  });
});

describe('v1 relative input queue', () => {
  // 大量缩放后立即反向再点选，验证单包限制不会丢步，也不会把点选提前到缩放之前。
  it('delivers the entire zoom burst in order without predicting either boundary', () => {
    const queue = new CommandQueue();
    for (let i = 0; i < 103; i++) queue.push({ type: 'camera.zoom', payload: { steps: 1 } });
    queue.push({ type: 'camera.zoom', payload: { steps: -6 } });
    queue.push({ type: 'camera.focus', payload: { u: 0.1, v: 0.9 } });
    for (const steps of [...Array(25).fill(4), 3, -4, -2]) {
      expect(queue.take()).toEqual({ type: 'camera.zoom', payload: { steps } });
    }
    expect(queue.take()?.type).toBe('camera.focus');
    expect(queue.length).toBe(0);
  });
  it('preserves both axes and gesture ordering when coalescing pending drags', () => {
    const queue = new CommandQueue();
    for (let i = 0; i < 3; i++) queue.push({ type: 'camera.rotate', payload: { deltaX: 0.5, deltaY: -0.25 } });
    queue.push({ type: 'camera.pan', payload: { deltaX: 0, deltaY: 0.5 } });
    expect(queue.take()?.payload).toEqual({ deltaX: 0.75, deltaY: -0.375 });
    expect(queue.take()?.payload).toEqual({ deltaX: 0.75, deltaY: -0.375 });
    expect(queue.take()?.type).toBe('camera.pan');
  });
});
