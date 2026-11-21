import { Config, Flags, PixelStreaming, TextParameters } from '@epicgames-ps/lib-pixelstreamingfrontend-ue5.8';
import './style.css';

type CameraState = { location: number[]; rotation: number[]; fov: number };
type UEState = { sceneId: string; camera: CameraState };
type UEReply = { version: 1; type: string; requestId?: string; success?: boolean; message?: string; state?: UEState; payload?: UEState };
type Pending = { resolve: (reply: UEReply) => void; timer: number };
type CameraCommand = 'camera.rotate' | 'camera.pan';
type Point = { x: number; y: number };

const $ = <T extends HTMLElement>(id: string) => document.getElementById(id) as T;
const statusDot = $('connection-dot');
const statusLabel = $('connection-label');
const placeholder = $('stream-placeholder');
const errorBox = $('stream-error');
const operationMessage = $('operation-message');
const sceneSelect = $('scene-select') as HTMLSelectElement;
const streamFrame = $('stream-frame');
const pending = new Map<string, Pending>();
let stream: PixelStreaming | undefined;
let connected = false;
let lastMessageTimer = 0;
let queuedCamera: { type: CameraCommand; deltaX: number; deltaY: number } | undefined;
let activePointers = new Map<number, Point & { pointerType: string; button: number }>();
let mouseGesture: 'rotate' | 'pan' | undefined;
let pinchDistance = 0;
let pinchCenter: Point | undefined;
let wheelAccumulator = 0;
let queuedZoom = 0;

function clamp(value: number, min = -1, max = 1) {
  return Math.max(min, Math.min(max, value));
}

function queueCamera(type: CameraCommand, deltaX: number, deltaY: number) {
  if (!connected || !stream) return;
  const current = queuedCamera;
  if (current && current.type === type) {
    current.deltaX = clamp(current.deltaX + deltaX);
    current.deltaY = clamp(current.deltaY + deltaY);
  } else if (!current) {
    queuedCamera = { type, deltaX: clamp(deltaX), deltaY: clamp(deltaY) };
  } else {
    void flushCameraQueue();
    queuedCamera = { type, deltaX: clamp(deltaX), deltaY: clamp(deltaY) };
    return;
  }
  void flushCameraQueue();
}

function queueZoom(steps: number) {
  if (!connected || !stream) return;
  queuedZoom = clamp(queuedZoom + steps, -4, 4);
  void flushCameraQueue();
}

async function flushCameraQueue() {
  if (pending.size > 0 || !connected || (!queuedCamera && queuedZoom === 0)) return;
  if (queuedZoom !== 0 && pending.size === 0) {
    const steps = queuedZoom;
    queuedZoom = 0;
    await send('camera.zoom', { steps });
    if (queuedZoom !== 0 || queuedCamera) void flushCameraQueue();
    return;
  }
  if (pending.size > 0 || !connected) return;
  if (!queuedCamera) return;
  const command = queuedCamera;
  queuedCamera = undefined;
  await send(command.type, { deltaX: command.deltaX, deltaY: command.deltaY });
  if (queuedCamera || queuedZoom !== 0) void flushCameraQueue();
}

function gestureDelta(delta: number, size: number) {
  return clamp((delta / Math.max(size, 1)) * 2);
}

function pointerPair() {
  return [...activePointers.values()].slice(0, 2);
}

function pairMetrics() {
  const pair = pointerPair();
  if (pair.length < 2) return undefined;
  const [first, second] = pair;
  return {
    distance: Math.hypot(second.x - first.x, second.y - first.y),
    center: { x: (first.x + second.x) / 2, y: (first.y + second.y) / 2 },
  };
}

function setStatus(label: string, kind: 'offline' | 'connecting' | 'online' | 'error') {
  statusLabel.textContent = label;
  statusDot.dataset.state = kind;
  connected = kind === 'online';
  document.querySelectorAll<HTMLButtonElement>('[data-action], .zoom-button').forEach((button) => {
    button.disabled = !connected;
  });
  sceneSelect.disabled = !connected;
  if (connected) {
    placeholder.classList.add('hidden');
    errorBox.textContent = '';
  } else if (kind === 'offline') {
    placeholder.classList.remove('hidden');
  }
}

function showError(message: string) {
  errorBox.textContent = message;
  errorBox.classList.add('visible');
}

function updateState(state: UEState) {
  $('state-scene').textContent = state.sceneId || '未知';
  $('state-location').textContent = state.camera?.location?.map((v) => Number(v).toFixed(0)).join(', ') ?? '—';
  $('state-fov').textContent = Number.isFinite(state.camera?.fov) ? `${state.camera.fov.toFixed(1)}°` : '—';
  $('state-badge').textContent = '已同步';
  if ([...sceneSelect.options].some((option) => option.value === state.sceneId)) sceneSelect.value = state.sceneId;
}

function onReply(raw: string) {
  let reply: UEReply;
  try {
    reply = JSON.parse(raw) as UEReply;
  } catch {
    showError('UE 返回了无法识别的消息');
    return;
  }
  const request = reply.requestId ? pending.get(reply.requestId) : undefined;
  if (request && reply.requestId) {
    window.clearTimeout(request.timer);
    pending.delete(reply.requestId);
    request.resolve(reply);
  }
  if (reply.state) updateState(reply.state);
  else if (reply.type === 'state.update' && reply.payload) updateState(reply.payload);
  if (reply.type === 'command.result') {
    operationMessage.textContent = reply.success ? (reply.message || '操作已执行') : `操作失败：${reply.message || '未知错误'}`;
    operationMessage.dataset.error = String(!reply.success);
    window.clearTimeout(lastMessageTimer);
    lastMessageTimer = window.setTimeout(() => { operationMessage.textContent = ''; }, 4500);
  }
}

function getSignallingUrl() {
  const field = $('signalling-url') as HTMLInputElement;
  const value = field.value.trim();
  const url = new URL(value);
  if (!['ws:', 'wss:'].includes(url.protocol)) throw new Error('信令地址必须使用 ws:// 或 wss://');
  return url.toString();
}

function connect() {
  let url: string;
  try {
    url = getSignallingUrl();
  } catch (error) {
    showError(error instanceof Error ? error.message : '信令地址无效');
    return;
  }
  if (!stream) {
    const config = new Config({ useUrlParams: false });
    config.setFlagEnabled(Flags.AutoConnect, false);
    config.setFlagEnabled(Flags.MouseInput, false);
    config.setFlagEnabled(Flags.KeyboardInput, false);
    config.setFlagEnabled(Flags.TouchInput, false);
    stream = new PixelStreaming(config, { videoElementParent: $('video-root') });
    stream.addEventListener('webRtcConnecting', () => setStatus('正在连接', 'connecting'));
    stream.addEventListener('webRtcConnected', () => {
      setStatus('已连接', 'online');
      void send('state.get', {});
    });
    stream.addEventListener('webRtcFailed', () => { setStatus('连接失败', 'error'); showError('WebRTC 建连失败，请检查大屏服务和网络后重试'); });
    stream.addEventListener('webRtcDisconnected', () => { setStatus('连接中断', 'offline'); showError('与大屏的连接已断开'); });
    stream.addResponseEventListener('pad-control', onReply);
  }
  stream.config.setTextSetting(TextParameters.SignallingServerUrl, url);
  setStatus('正在连接', 'connecting');
  errorBox.textContent = '';
  try {
    stream.connect();
  } catch (error) {
    setStatus('连接失败', 'error');
    showError(error instanceof Error ? error.message : '无法连接信令服务');
  }
}

async function send(type: string, payload: Record<string, unknown>) {
  if (!connected || !stream) return;
  if (pending.size > 0) {
    if ((type === 'camera.rotate' || type === 'camera.pan') && typeof payload.deltaX === 'number' && typeof payload.deltaY === 'number') {
      queueCamera(type, payload.deltaX, payload.deltaY);
      return;
    }
    if (type === 'camera.zoom' && typeof payload.steps === 'number') {
      queueZoom(payload.steps);
      return;
    }
    operationMessage.textContent = '请等待当前操作完成';
    operationMessage.dataset.error = 'true';
    return;
  }
  const requestId = crypto.randomUUID();
  const request = new Promise<UEReply>((resolve) => {
    const timer = window.setTimeout(() => {
      pending.delete(requestId);
      resolve({ version: 1, type: 'timeout', requestId, success: false, message: '等待 UE 响应超时' });
    }, 5000);
    pending.set(requestId, { resolve, timer });
  });
  const sent = stream.emitUIInteraction({ version: 1, type, requestId, payload });
  if (!sent) {
    const waiting = pending.get(requestId);
    if (waiting) window.clearTimeout(waiting.timer);
    pending.delete(requestId);
    operationMessage.textContent = '发送失败：数据通道未就绪';
    operationMessage.dataset.error = 'true';
    return;
  }
  const result = await request;
  if (result.type === 'timeout') {
    operationMessage.textContent = result.message || '等待 UE 响应超时';
    operationMessage.dataset.error = 'true';
  }
  if (queuedCamera || queuedZoom !== 0) void flushCameraQueue();
}

function sendStep(button: HTMLElement) {
  const action = button.dataset.action;
  if (action === 'reset') {
    void send('camera.reset', {});
  }
}

document.querySelectorAll<HTMLElement>('[data-action]').forEach((button) => button.addEventListener('click', () => sendStep(button)));
sceneSelect.addEventListener('change', () => void send('scene.set', { sceneId: sceneSelect.value }));
$('connect').addEventListener('click', connect);
$('reconnect').addEventListener('click', () => {
  if (!stream) connect();
  else {
    setStatus('正在重连', 'connecting');
    stream.reconnect();
  }
});

const defaultProtocol = location.protocol === 'https:' ? 'wss:' : 'ws:';
const defaultUrl = new URLSearchParams(location.search).get('ss') || `${defaultProtocol}//${location.hostname}:80`;
($('signalling-url') as HTMLInputElement).value = defaultUrl;
setStatus('未连接', 'offline');

function endPointer(pointerId: number) {
  activePointers.delete(pointerId);
  if (activePointers.size < 2) {
    pinchDistance = 0;
    pinchCenter = undefined;
  }
  if (activePointers.size === 0) mouseGesture = undefined;
}

streamFrame.addEventListener('contextmenu', (event) => event.preventDefault());
streamFrame.addEventListener('pointerdown', (event) => {
  if (!connected || (event.pointerType === 'mouse' && event.button !== 0 && event.button !== 2)) return;
  event.preventDefault();
  streamFrame.setPointerCapture(event.pointerId);
  activePointers.set(event.pointerId, { x: event.clientX, y: event.clientY, pointerType: event.pointerType, button: event.button });
  if (event.pointerType === 'mouse') mouseGesture = event.button === 2 ? 'pan' : 'rotate';
  if (activePointers.size >= 2) {
    mouseGesture = 'pan';
    const metrics = pairMetrics();
    pinchDistance = metrics?.distance ?? 0;
    pinchCenter = metrics?.center;
  }
});

streamFrame.addEventListener('pointermove', (event) => {
  const previous = activePointers.get(event.pointerId);
  if (!previous || !connected) return;
  event.preventDefault();
  const oldMetrics = pairMetrics();
  activePointers.set(event.pointerId, { ...previous, x: event.clientX, y: event.clientY });
  const rect = streamFrame.getBoundingClientRect();
  const currentMetrics = pairMetrics();
  if (event.pointerType === 'touch' && oldMetrics && currentMetrics && activePointers.size >= 2) {
    const distanceDelta = currentMetrics.distance - oldMetrics.distance;
    if (Math.abs(distanceDelta) >= 3) {
      // Pinch out means zoom in: a positive step lowers UE's field of view.
      queueZoom(distanceDelta > 0 ? 1 : -1);
    } else if (pinchCenter) {
      queueCamera('camera.pan', gestureDelta(currentMetrics.center.x - pinchCenter.x, rect.width), gestureDelta(currentMetrics.center.y - pinchCenter.y, rect.height));
    }
    pinchDistance = currentMetrics.distance;
    pinchCenter = currentMetrics.center;
    return;
  }
  const deltaX = gestureDelta(event.clientX - previous.x, rect.width);
  const deltaY = gestureDelta(event.clientY - previous.y, rect.height);
  if (!deltaX && !deltaY) return;
  queueCamera(mouseGesture === 'pan' ? 'camera.pan' : 'camera.rotate', deltaX, deltaY);
});

for (const eventName of ['pointerup', 'pointercancel']) {
  streamFrame.addEventListener(eventName, (event) => endPointer((event as PointerEvent).pointerId));
}

streamFrame.addEventListener('wheel', (event) => {
  if (!connected) return;
  event.preventDefault();
  wheelAccumulator += event.deltaY;
  while (Math.abs(wheelAccumulator) >= 80) {
    queueZoom(wheelAccumulator > 0 ? -1 : 1);
    wheelAccumulator += wheelAccumulator > 0 ? -80 : 80;
  }
}, { passive: false });
