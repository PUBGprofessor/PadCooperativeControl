import { afterEach, expect, it, vi } from 'vitest';

type Packet = { type: string; requestId: string; payload: Record<string, number> };
// 保留真实页面事件处理和请求队列，只替换 Pixel Streaming 的收发边界，让测试逐条控制 UE 回执。
const wire = vi.hoisted(() => ({
  sent: [] as Packet[],
  reply: (_json: string) => {},
  close: () => {},
}));

vi.mock('./controlDrawer', () => ({ initControlDrawer() {} }));
vi.mock('@epicgames-ps/lib-pixelstreamingfrontend-ue5.8', () => ({
  Flags: {}, TextParameters: {}, Config: class { setFlagEnabled() {} },
  PixelStreaming: class {
    config = { setTextSetting() {} };
    listeners: Record<string, (evt?: unknown) => void> = {};
    addEventListener(name: string, fn: () => void) { this.listeners[name] = fn; }
    addResponseEventListener(_name: string, fn: typeof wire.reply) { wire.reply = fn; }
    emitUIInteraction(packet: Packet) { wire.sent.push(packet); return true; }
    connect() {
      this.listeners.webRtcConnected();
      this.listeners.dataChannelOpen({ data: {} });
      wire.close = () => this.listeners.dataChannelClose({ data: {} });
    }
  },
}));

afterEach(() => { vi.useRealTimers(); vi.unstubAllGlobals(); });

it('sends cropped taps and all pinch steps in order, retrying only rejected packets', async () => {
  vi.useFakeTimers();
  // 2:1 的视频居中裁剪到正方形后，元素宽度 25% 的触点对应完整画面宽度的 37.5%。
  const video = { videoWidth: 1600, videoHeight: 800, getBoundingClientRect: () => ({ left: 0, top: 0, width: 800, height: 800 }) };
  class ElementStub extends EventTarget {
    dataset = {};
    options = [];
    classList = { add() {}, remove() {} };
    querySelector() { return video; }
    setPointerCapture() {}
    hasPointerCapture() { return false; }
  }
  const elements = new Map<string, ElementStub>();
  function element(id: string) {
    if (!elements.has(id)) elements.set(id, new ElementStub());
    return elements.get(id)!;
  }
  vi.stubGlobal('document', { getElementById: element, querySelectorAll: () => [] });
  vi.stubGlobal('window', globalThis);
  vi.stubGlobal('location', new URL('http://localhost'));
  vi.stubGlobal('getComputedStyle', () => ({ objectFit: 'cover' }));
  await import('./main');
  element('connect').dispatchEvent(new Event('click'));
  const pointer = (type: string, id: number, x: number, y = 400) => {
    element('stream-frame').dispatchEvent(Object.assign(new Event('pointer' + type), {
      pointerId: id, clientX: x, clientY: y, pointerType: 'touch', button: 0,
    }));
  };
  async function acknowledge(message = 'ok') {
    wire.reply(JSON.stringify({ version: 1, type: 'command.result', requestId: wire.sent.at(-1)!.requestId,
      success: message === 'ok', message, state: { sceneId: 'Earth' } }));
    await vi.advanceTimersByTimeAsync(45);
  }
  expect(wire.sent[0].type).toBe('state.get');
  for (const id of [1, 2]) { pointer('down', id, 200); pointer('up', id, 200); }
  expect(wire.sent).toHaveLength(1);
  await acknowledge();
  expect(wire.sent[1]).toMatchObject({ version: 1, type: 'camera.focus', payload: { u: 0.375, v: 0.5 } });
  // 两指拉开 198 px，共 11 步。中间模拟一次明确的限流拒绝，重试后实际执行仍应为 4 + 4 + 3。
  pointer('down', 3, 200);
  pointer('down', 4, 300);
  pointer('move', 4, 498);
  pointer('up', 4, 498);
  pointer('up', 3, 200);
  await acknowledge();
  await acknowledge('rate_limited');
  await acknowledge();
  await acknowledge();
  expect(wire.sent.slice(2).map(packet => packet.payload.steps)).toEqual([4, 4, 4, 3]);
  expect(new Set(wire.sent.map(packet => packet.requestId)).size).toBe(wire.sent.length);
  pointer('down', 5, 200);
  pointer('move', 5, 280);
  wire.close();
  await vi.advanceTimersByTimeAsync(5500);
  expect(wire.sent).toHaveLength(6);
});
