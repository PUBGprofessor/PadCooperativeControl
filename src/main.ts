// 使用 Epic 为 UE 5.8 发布的 Pixel Streaming 前端库：它负责 WebSocket 信令、WebRTC 视频和数据通道。
import { Config, Flags, PixelStreaming, TextParameters } from '@epicgames-ps/lib-pixelstreamingfrontend-ue5.8';
import './style.css';

// 这些类型描述 UE 回传给网页的权威状态，以及 Pixel Streaming 通道上的协议消息。
type CameraState = { location: number[]; rotation: number[]; fov: number };
type UEState = { sceneId: string; viewId?: string; viewAvailable?: boolean; camera: CameraState };
type UEReply = { version: 1; type: string; requestId?: string; success?: boolean; message?: string; state?: UEState; payload?: UEState };
type Pending = { resolve: (reply: UEReply) => void; timer: number };
type CameraCommand = 'camera.rotate' | 'camera.pan';
type Point = { x: number; y: number };

// 页面不依赖框架；通过固定 id 取得 HTML 控件，便于初学者从 index.html 找到对应元素。
const $ = <T extends HTMLElement>(id: string) => document.getElementById(id) as T;
const statusDot = $('connection-dot');
const statusLabel = $('connection-label');
const placeholder = $('stream-placeholder');
const errorBox = $('stream-error');
const operationMessage = $('operation-message');
const sceneSelect = $('scene-select') as HTMLSelectElement;
const viewButtons = [...document.querySelectorAll<HTMLButtonElement>('[data-view-id]')];
const streamFrame = $('stream-frame');
const pending = new Map<string, Pending>();
let stream: PixelStreaming | undefined;
let connected = false;
let viewControlsAvailable = false;
let lastMessageTimer = 0;

// 正在发送的请求只允许一个；此队列把高频拖动/滚轮变化合并，等 UE 回执后继续发送。
let queuedCamera: { type: CameraCommand; deltaX: number; deltaY: number } | undefined;
// Pointer Events 同时处理鼠标和触摸屏。双指手势需要保存当前指针位置。
let activePointers = new Map<number, Point & { pointerType: string; button: number }>();
let mouseGesture: 'rotate' | 'pan' | undefined;
let pinchDistance = 0;
let pinchCenter: Point | undefined;
let wheelAccumulator = 0;
let queuedZoom = 0;

// UE 协议要求相对变化限制在 [-1, 1]；合并多次操作时也要再次限幅。
function clamp(value: number, min = -1, max = 1) {
  return Math.max(min, Math.min(max, value));
}

function queueCamera(type: CameraCommand, deltaX: number, deltaY: number) {
  if (!connected || !stream) return;
  const current = queuedCamera;
  // 连续相同类型的拖动量相加；如果用户在等待回执时切换旋转/平移模式，保留最新模式的手势。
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

// 把多个缩放步数合并，避免快速滚轮/捏合造成大量重复网络请求。
function queueZoom(steps: number) {
  if (!connected || !stream) return;
  queuedZoom = clamp(queuedZoom + steps, -4, 4);
  void flushCameraQueue();
}

async function flushCameraQueue() {
  // pending 表示有一条命令尚未收到 UE 回执，所以此时不并发发送下一条。
  // 缩放先发送，之后再发送合并后的相机拖动量；send 完成后会再次调用本函数排空队列。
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

// 将屏幕像素距离换算成归一化相对值。屏幕坐标约定是 X 向右为正、Y 向下为正；
// deltaY 原样发给 UE，俯仰方向由 UE 相机适配层解释，前后端不能重复翻转。
function gestureDelta(delta: number, size: number) {
  return clamp((delta / Math.max(size, 1)) * 2);
}

function pointerPair() {
  // 多点触控时只使用最先加入的两根手指，其余触点不参与这一组手势计算。
  return [...activePointers.values()].slice(0, 2);
}

function pairMetrics() {
  const pair = pointerPair();
  if (pair.length < 2) return undefined;
  const [first, second] = pair;
  return {
    // 两指间的欧氏距离用于识别捏合缩放；两指中点用于识别双指平移。
    distance: Math.hypot(second.x - first.x, second.y - first.y),
    center: { x: (first.x + second.x) / 2, y: (first.y + second.y) / 2 },
  };
}

// 连接状态统一控制交互按钮是否可用，并在连接后移除等待画面的占位层。
function setStatus(label: string, kind: 'offline' | 'connecting' | 'online' | 'error') {
  statusLabel.textContent = label;
  statusDot.dataset.state = kind;
  connected = kind === 'online';
  if (!connected) viewControlsAvailable = false;
  document.querySelectorAll<HTMLButtonElement>('[data-action], .zoom-button').forEach((button) => {
    button.disabled = !connected;
  });
  sceneSelect.disabled = !connected;
  for (const button of viewButtons) button.disabled = !(connected && viewControlsAvailable);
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

// 网页不自行推算相机状态，只显示 UE 回传的场景、视图、相机位置和视野角。
function updateViewSelection(viewId: string) {
  // 视图按钮的选中状态只来自 UE 的 state.viewId；点击按钮时不提前改变界面。
  for (const button of viewButtons) {
    const selected = button.dataset.viewId === viewId;
    button.dataset.selected = String(selected);
    button.setAttribute('aria-pressed', String(selected));
  }
}

function updateState(state: UEState) {
  $('state-scene').textContent = state.sceneId || '未知';
  $('state-view').textContent = state.viewId || '未知';
  updateViewSelection(state.viewId || '');
  // 视图能力必须由 UE 明确声明；字段缺失或非 true 时保持关闭，避免误发不支持的命令。
  viewControlsAvailable = state.viewAvailable === true;
  for (const button of viewButtons) button.disabled = !(connected && viewControlsAvailable);
  $('state-location').textContent = state.camera?.location?.map((v) => Number(v).toFixed(0)).join(', ') ?? '—';
  $('state-fov').textContent = Number.isFinite(state.camera?.fov) ? `${state.camera.fov.toFixed(1)}°` : '—';
  $('state-badge').textContent = '已同步';
  if ([...sceneSelect.options].some((option) => option.value === state.sceneId)) sceneSelect.value = state.sceneId;
}

// UE 的回复带有 requestId；用它找到对应等待中的请求并结束超时计时。
// 普通结果用 state 字段，地图切换后的广播状态用 state.update.payload。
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
  // URL 构造器会拒绝格式错误的地址；这里再限制协议，避免把网页 HTTP 地址误当 WebSocket 地址。
  const url = new URL(value);
  if (!['ws:', 'wss:'].includes(url.protocol)) throw new Error('信令地址必须使用 ws:// 或 wss://');
  return url.toString();
}

// 这里连接的是浏览器 Player 端信令地址（默认 HTTP/WebSocket 端口 80），不是 UE streamer 的 8888 端口。
// 视频由 WebRTC 传输；相机控制和状态 JSON 则走同一 Pixel Streaming 会话的数据通道。
function connect() {
  let url: string;
  try {
    url = getSignallingUrl();
  } catch (error) {
    showError(error instanceof Error ? error.message : '信令地址无效');
    return;
  }
  if (!stream) {
    // 页面已自行读取 ?ss 和连接设置，因此关闭库的 URL 参数读取，避免其额外限制信令主机名。
    const config = new Config({ useUrlParams: false });
    // 禁用原始鼠标/键盘/触屏直通。手势由本文件翻译成业务 JSON，避免 UE 默认输入与自定义控制重复执行。
    config.setFlagEnabled(Flags.AutoConnect, false);
    config.setFlagEnabled(Flags.MouseInput, false);
    config.setFlagEnabled(Flags.KeyboardInput, false);
    config.setFlagEnabled(Flags.TouchInput, false);
    stream = new PixelStreaming(config, { videoElementParent: $('video-root') });
    stream.addEventListener('webRtcConnecting', () => setStatus('正在连接', 'connecting'));
    stream.addEventListener('webRtcConnected', () => {
      setStatus('已连接', 'online');
      // 新连接或重连后重新向 UE 查询，不能使用浏览器保留的旧状态。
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

// 发送一条带唯一 requestId 的协议请求。成功/失败结果必须由 UE 回传；没有回执会在 5 秒后提示超时。
async function send(type: string, payload: Record<string, unknown>) {
  if (!connected || !stream) return;
  if (pending.size > 0) {
    // 相机操作是高频相对变化，合并排队；复位/切图等离散操作则提示用户等待当前请求。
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

// HTML 中唯一保留的相机按钮是复位；旋转、平移、缩放由视频区域手势触发。
function sendStep(button: HTMLElement) {
  const action = button.dataset.action;
  if (action === 'reset') {
    void send('camera.reset', {});
  }
}

document.querySelectorAll<HTMLElement>('[data-action]').forEach((button) => button.addEventListener('click', () => sendStep(button)));
sceneSelect.addEventListener('change', () => void send('scene.set', { sceneId: sceneSelect.value }));
for (const button of viewButtons) {
  button.addEventListener('click', () => {
    const viewId = button.dataset.viewId;
    if (viewId) void send('view.set', { viewId });
  });
}
$('connect').addEventListener('click', connect);
$('reconnect').addEventListener('click', () => {
  if (!stream) connect();
  else {
    setStatus('正在重连', 'connecting');
    stream.reconnect();
  }
});

const defaultProtocol = location.protocol === 'https:' ? 'wss:' : 'ws:';
// ?ss 可指定另一台信令服务器；未指定时使用当前网页主机的 Player 端口 80。
const defaultUrl = new URLSearchParams(location.search).get('ss') || `${defaultProtocol}//${location.hostname}:80`;
($('signalling-url') as HTMLInputElement).value = defaultUrl;
setStatus('未连接', 'offline');

function endPointer(pointerId: number) {
  // 触点抬起或浏览器取消手势时删除对应 pointer；少于两指后清空捏合基准，防止下一次手势沿用旧数据。
  activePointers.delete(pointerId);
  if (activePointers.size < 2) {
    pinchDistance = 0;
    pinchCenter = undefined;
  }
  if (activePointers.size === 0) mouseGesture = undefined;
}

// 保留浏览器默认右键菜单会打断“右键拖动平移”，因此只在视频区域内取消菜单。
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
    // 双指间距变化用于缩放，双指中心移动用于平移。
    const distanceDelta = currentMetrics.distance - oldMetrics.distance;
    if (Math.abs(distanceDelta) >= 3) {
      // 两指间距增大表示捏开，转换为正缩放步；UE 收到后会缩小视野角完成放大。
      queueZoom(distanceDelta > 0 ? 1 : -1);
    } else if (pinchCenter) {
      queueCamera('camera.pan', gestureDelta(currentMetrics.center.x - pinchCenter.x, rect.width), gestureDelta(currentMetrics.center.y - pinchCenter.y, rect.height));
    }
    pinchDistance = currentMetrics.distance;
    pinchCenter = currentMetrics.center;
    return;
  }
  const deltaX = gestureDelta(event.clientX - previous.x, rect.width);
  // 鼠标左键或单指发送旋转；右键发送平移。deltaY 是屏幕方向的原始变化量。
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
    // 将不同鼠标滚轮步长统一为每 80 像素一个协议缩放步。
    queueZoom(wheelAccumulator > 0 ? -1 : 1);
    wheelAccumulator += wheelAccumulator > 0 ? -80 : 80;
  }
}, { passive: false });
