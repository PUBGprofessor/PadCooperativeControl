// 使用 Epic 为 UE 5.8 发布的 Pixel Streaming 前端库：它负责 WebSocket 信令、WebRTC 视频和数据通道。
import { Config, Flags, PixelStreaming, TextParameters } from '@epicgames-ps/lib-pixelstreamingfrontend-ue5.8';
import { classifyTwoFingerGesture, gestureForRemainingPointer, type TwoFingerGestureMode } from './twoFingerGesture';
import { createRequestId } from './requestId';
import { initControlDrawer } from './controlDrawer';

// 这些类型描述 UE 回传给网页的权威状态，以及 Pixel Streaming 通道上的协议消息。
type CameraState = { location: number[]; rotation: number[]; fov: number };
type UEState = { sceneId: string; viewId?: string; viewAvailable?: boolean; camera: CameraState };
type UEReply = { version: 1; type: string; requestId?: string; success?: boolean; message?: string; state?: UEState; payload?: UEState };
type Pending = { resolve: (reply: UEReply) => void; timer: number };
type CameraCommand = 'camera.rotate' | 'camera.pan';
type Point = { x: number; y: number };

// 页面不依赖框架；通过固定 id 取得 HTML 控件，便于从 index.html 找到对应元素。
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
let dataChannelOpen = false;
let stateRequestedForConnection = false;
let stateSynchronizedForConnection = false;
let stateRequestAttempts = 0;
let stateQueryRetryTimer: number | undefined;
let viewControlsAvailable = false;
let lastMessageTimer = 0;
const debugEnabled = new URLSearchParams(location.search).get('debug') === '1';
let lastGestureDebugAt = 0;
let lastSendDebugAt = 0;
let lastPointerMoveDebugAt = 0;

function debugLog(message: string, details?: unknown) {
  if (debugEnabled) console.debug(`[pad-control] ${message}`, details ?? '');
}

function debugLogThrottled(message: string, details: unknown, lastLoggedAt: number) {
  const now = Date.now();
  if (debugEnabled && now - lastLoggedAt >= 250) {
    debugLog(message, details);
    return now;
  }
  return lastLoggedAt;
}

// 正在发送的请求只允许一个；此队列把高频拖动/滚轮变化合并，等 UE 回执后继续发送。
let queuedCamera: { type: CameraCommand; deltaX: number; deltaY: number } | undefined;
// Pointer Events 同时处理鼠标和触摸屏。双指手势需要保存当前指针位置。
let activePointers = new Map<number, Point & { pointerType: string; button: number }>();
let mouseGesture: 'rotate' | 'pan' | undefined;
let twoFingerMode: TwoFingerGestureMode = 'undecided';
let pinchStartDistance = 0;
let pinchZoomBaseline = 0;
let pinchStartCenter: Point | undefined;
let pinchCenter: Point | undefined;
let wheelAccumulator = 0;
let queuedZoom = 0;

// UE 协议要求相对变化限制在 [-1, 1]；合并多次操作时也要再次限幅。
function clamp(value: number, min = -1, max = 1) {
  return Math.max(min, Math.min(max, value));
}

function queueCamera(type: CameraCommand, deltaX: number, deltaY: number) {
  if (!connected || !dataChannelOpen || !stream) return;
  lastGestureDebugAt = debugLogThrottled('camera gesture queued', { type, deltaX, deltaY }, lastGestureDebugAt);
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
  // 调用 flushCameraQueue 尝试发送
  void flushCameraQueue();
}

// 把多个缩放步数合并，避免快速滚轮/捏合造成大量重复网络请求。
function queueZoom(steps: number) {
  if (!connected || !dataChannelOpen || !stream) return;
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
  // 最终调用 send 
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

function resetTwoFingerGesture() {
  twoFingerMode = 'undecided';
  pinchStartDistance = 0;
  pinchZoomBaseline = 0;
  pinchStartCenter = undefined;
  pinchCenter = undefined;
}

function beginTwoFingerGesture() {
  resetTwoFingerGesture();
  const metrics = pairMetrics();
  if (!metrics) return;
  pinchStartDistance = metrics.distance;
  pinchZoomBaseline = metrics.distance;
  pinchStartCenter = metrics.center;
  pinchCenter = metrics.center;
}

function clearPendingRequests(message: string) {
  for (const [requestId, request] of pending) {
    window.clearTimeout(request.timer);
    pending.delete(requestId);
    request.resolve({ version: 1, type: 'timeout', requestId, success: false, message });
  }
}

function clearStateQueryRetry() {
  if (stateQueryRetryTimer !== undefined) {
    window.clearTimeout(stateQueryRetryTimer);
    stateQueryRetryTimer = undefined;
  }
}

function resetGestureInput() {
  // 断连时丢弃尚未发送的拖动和触点，不能把旧手势带到重新连接后的新画面。
  for (const pointerId of activePointers.keys()) {
    try {
      if (streamFrame.hasPointerCapture(pointerId)) streamFrame.releasePointerCapture(pointerId);
    } catch {
      // 浏览器可能已自动释放指针捕获；下面仍会清空本地手势状态。
    }
  }
  activePointers.clear();
  mouseGesture = undefined;
  queuedCamera = undefined;
  queuedZoom = 0;
  wheelAccumulator = 0;
  resetTwoFingerGesture();
}

function updateControlAvailability() {
  const controlsReady = connected && dataChannelOpen;
  document.querySelectorAll<HTMLButtonElement>('[data-action], .zoom-button').forEach((button) => {
    button.disabled = !controlsReady;
  });
  sceneSelect.disabled = !controlsReady;
  for (const button of viewButtons) button.disabled = !(controlsReady && viewControlsAvailable);
}

// 连接状态统一控制交互按钮是否可用，并在连接后移除等待画面的占位层。
function setStatus(label: string, kind: 'offline' | 'connecting' | 'online' | 'error') {
  statusLabel.textContent = label;
  statusDot.dataset.state = kind;
  connected = kind === 'online';
  if (!connected) {
    clearPendingRequests('连接已断开，操作未确认');
    clearStateQueryRetry();
    resetGestureInput();
    dataChannelOpen = false;
    stateRequestedForConnection = false;
    stateSynchronizedForConnection = false;
    stateRequestAttempts = 0;
    viewControlsAvailable = false;
  }
  updateControlAvailability();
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
  stateSynchronizedForConnection = true;
  stateRequestedForConnection = false;
  stateRequestAttempts = 0;
  clearStateQueryRetry();
  debugLog('UE state received', {
    sceneId: state.sceneId,
    viewId: state.viewId,
    viewAvailable: state.viewAvailable,
  });
  $('state-scene').textContent = state.sceneId || '未知';
  $('state-view').textContent = state.viewId || '未知';
  updateViewSelection(state.viewId || '');
  // 视图能力必须由 UE 明确声明；字段缺失或非 true 时保持关闭，避免误发不支持的命令。
  viewControlsAvailable = state.viewAvailable === true;
  updateControlAvailability();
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
    debugLog('unparseable pad-control response', raw);
    showError('UE 返回了无法识别的消息');
    return;
  }
  debugLog('pad-control response', {
    type: reply.type,
    requestId: reply.requestId,
    success: reply.success,
  });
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

    // 创建视频播放实例，并指定将 Pixel Streaming 创建和管理的视频元素放到 HTML 中 ID 为 video-root 的容器内
    stream = new PixelStreaming(config, { videoElementParent: $('video-root') });

    // 注册了多个 Pixel Streaming 事件
    stream.addEventListener('webRtcConnecting', () => {
      setStatus('正在连接', 'connecting');
      debugLog('WebRTC connecting');
    });
    stream.addEventListener('webRtcConnected', () => {
      setStatus('已连接', 'online');
      debugLog('WebRTC connected', { dataChannelOpen });
      requestConnectionState();
    });
    stream.addEventListener('dataChannelOpen', ({ data }) => {
      debugLog('Pixel Streaming data channel open', { label: data.label });
      if (data.label !== 'recv-datachannel') {
        dataChannelOpen = true;
        updateControlAvailability();
        requestConnectionState();
      }
    });
    stream.addEventListener('dataChannelClose', ({ data }) => {
      debugLog('Pixel Streaming data channel closed', { label: data.label });
      if (data.label !== 'recv-datachannel') {
        clearPendingRequests('数据通道已关闭，操作未确认');
        clearStateQueryRetry();
        resetGestureInput();
        dataChannelOpen = false;
        stateRequestedForConnection = false;
        stateSynchronizedForConnection = false;
        stateRequestAttempts = 0;
        viewControlsAvailable = false;
        updateControlAvailability();
      }
    });
    stream.addEventListener('dataChannelError', ({ data }) => {
      debugLog('Pixel Streaming data channel error', { label: data.label });
      if (data.label !== 'recv-datachannel') {
        clearPendingRequests('数据通道异常，操作未确认');
        clearStateQueryRetry();
        resetGestureInput();
        dataChannelOpen = false;
        stateRequestedForConnection = false;
        stateSynchronizedForConnection = false;
        stateRequestAttempts = 0;
        viewControlsAvailable = false;
        updateControlAvailability();
      }
    });
    stream.addEventListener('webRtcFailed', () => {
      setStatus('连接失败', 'error');
      debugLog('WebRTC failed');
      showError('WebRTC 建连失败，请检查大屏服务和网络后重试');
    });
    stream.addEventListener('webRtcDisconnected', () => {
      setStatus('连接中断', 'offline');
      debugLog('WebRTC disconnected');
      showError('与大屏的连接已断开');
    });
    stream.addResponseEventListener('pad-control', onReply);
  }
  // 设置了信令服务器地址
  stream.config.setTextSetting(TextParameters.SignallingServerUrl, url);
  setStatus('正在连接', 'connecting');
  errorBox.textContent = '';
  try {
    // 建立 WebSocket 信令连接，之后 Pixel Streaming 库会自动发起 WebRTC 建连。
    stream.connect();
  } catch (error) {
    setStatus('连接失败', 'error');
    showError(error instanceof Error ? error.message : '无法连接信令服务');
  }
}

function requestConnectionState() {
  if (!connected || !dataChannelOpen || stateRequestedForConnection || stateSynchronizedForConnection || stateRequestAttempts >= 3) return;
  // PixelStreaming 0.1.5 会在数据通道未开放时让 emitUIInteraction 返回 false。
  // 等待 dataChannelOpen 后查询，避免视频已连上但 UE 状态和视图能力未同步。
  stateRequestedForConnection = true;
  stateRequestAttempts += 1;
  debugLog('requesting UE state after data channel opened');
  void send('state.get', {}).then(() => {
    stateRequestedForConnection = false;
    if (stateSynchronizedForConnection || !connected || !dataChannelOpen || stateRequestAttempts >= 3) return;
    // 状态请求发送失败或 UE 没有回执时最多重试两次，保留 viewAvailable 的权威门控。
    clearStateQueryRetry();
    stateQueryRetryTimer = window.setTimeout(() => {
      stateQueryRetryTimer = undefined;
      requestConnectionState();
    }, 500);
  });
}

// 发送一条带唯一 requestId 的协议请求。成功/失败结果必须由 UE 回传；没有回执会在 5 秒后提示超时。
async function send(type: string, payload: Record<string, unknown>) {
  if (!connected || !dataChannelOpen || !stream) return;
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
  let requestId: string;
  try {
    // requestId 用于匹配 UE 回执；每条请求必须唯一，避免 UE 回执被误判为旧请求。
    requestId = createRequestId();
  } catch (error) {
    const message = error instanceof Error ? error.message : String(error);
    debugLog('requestId generation failed', message);
    operationMessage.textContent = '无法生成请求编号，请检查浏览器加密 API';
    operationMessage.dataset.error = 'true';
    return;
  }
  const request = new Promise<UEReply>((resolve) => {
    const timer = window.setTimeout(() => {
      pending.delete(requestId);
      resolve({ version: 1, type: 'timeout', requestId, success: false, message: '等待 UE 响应超时' });
    }, 5000);
    pending.set(requestId, { resolve, timer });
  });
  
  // 这个函数就是前端将自定义业务指令交给 Pixel Streaming 库的接口。Pixel Streaming 库负责将它发送到 UE 端。
  const sent = stream.emitUIInteraction({ version: 1, type, requestId, payload });
  
  if (type === 'state.get' || !sent) {
    debugLog('UI interaction sent', { type, requestId, sent });
  } else {
    lastSendDebugAt = debugLogThrottled('UI interaction sent', { type, requestId, sent }, lastSendDebugAt);
  }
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

initControlDrawer();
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
  if (!activePointers.delete(pointerId)) return;
  debugLog('pointer ended', { pointerId, activePointers: activePointers.size });
  if (activePointers.size >= 2) {
    mouseGesture = 'pan';
    beginTwoFingerGesture();
  } else {
    resetTwoFingerGesture();
    const remaining = activePointers.values().next().value as (Point & { pointerType: string; button: number }) | undefined;
    mouseGesture = gestureForRemainingPointer(remaining);
  }
}

// 保留浏览器默认右键菜单会打断“右键拖动平移”，因此只在视频区域内取消菜单。
streamFrame.addEventListener('contextmenu', (event) => event.preventDefault());
streamFrame.addEventListener('pointerdown', (event) => {
  if (!connected || !dataChannelOpen || (event.pointerType === 'mouse' && event.button !== 0 && event.button !== 2)) return;
  event.preventDefault();
  try {
    streamFrame.setPointerCapture(event.pointerId);
    debugLog('pointer captured', { pointerId: event.pointerId, pointerType: event.pointerType });
  } catch (error) {
    debugLog('pointer capture failed', {
      pointerId: event.pointerId,
      pointerType: event.pointerType,
      error: error instanceof Error ? error.message : String(error),
    });
  }
  activePointers.set(event.pointerId, { x: event.clientX, y: event.clientY, pointerType: event.pointerType, button: event.button });
  debugLog('pointer down', {
    pointerId: event.pointerId,
    pointerType: event.pointerType,
    button: event.button,
    activePointers: activePointers.size,
  });
  if (event.pointerType === 'mouse') mouseGesture = event.button === 2 ? 'pan' : 'rotate';
  if (activePointers.size >= 2) {
    mouseGesture = 'pan';
    if (activePointers.size === 2) beginTwoFingerGesture();
  }
});

streamFrame.addEventListener('pointermove', (event) => {
  lastPointerMoveDebugAt = debugLogThrottled('pointer move', {
    pointerId: event.pointerId,
    pointerType: event.pointerType,
    clientX: Math.round(event.clientX),
    clientY: Math.round(event.clientY),
    tracked: activePointers.has(event.pointerId),
    connected,
  }, lastPointerMoveDebugAt);
  const previous = activePointers.get(event.pointerId);
  if (!previous || !connected || !dataChannelOpen) return;
  event.preventDefault();
  activePointers.set(event.pointerId, { ...previous, x: event.clientX, y: event.clientY });
  const rect = streamFrame.getBoundingClientRect();
  const currentMetrics = pairMetrics();
  if (previous.pointerType === 'touch' && currentMetrics && activePointers.size >= 2) {
    // 双指手势识别
    const startCenter = pinchStartCenter;
    if (!startCenter) return;
    const previousMode = twoFingerMode;
    twoFingerMode = classifyTwoFingerGesture(
      twoFingerMode,
      pinchStartDistance,
      currentMetrics.distance,
      startCenter,
      currentMetrics.center,
    );
    if (twoFingerMode !== previousMode) {
      debugLog('two-finger gesture classified', {
        mode: twoFingerMode,
        distanceDelta: currentMetrics.distance - pinchStartDistance,
        centerDelta: Math.hypot(currentMetrics.center.x - startCenter.x, currentMetrics.center.y - startCenter.y),
      });
    }
    if (twoFingerMode === 'zoom') {
      // 双指间距达到一档阈值才缩放，避免自然抖动频繁触发；捏合方向与缩放步保持一致。
      const stepPixels = Math.max(18, pinchStartDistance * 0.12);
      let distanceDelta = currentMetrics.distance - pinchZoomBaseline;
      while (Math.abs(distanceDelta) >= stepPixels) {
        const step = distanceDelta > 0 ? 1 : -1;
        queueZoom(step);
        pinchZoomBaseline += step * stepPixels;
        distanceDelta = currentMetrics.distance - pinchZoomBaseline;
      }
    } else if (twoFingerMode === 'pan' && pinchCenter) {
      // 双指平移
      queueCamera('camera.pan', gestureDelta(currentMetrics.center.x - pinchCenter.x, rect.width), gestureDelta(currentMetrics.center.y - pinchCenter.y, rect.height));
      pinchCenter = currentMetrics.center;
    }
    return;
  }
  // 跳过了前面的双指识别，则判断为单指手势
  const deltaX = gestureDelta(event.clientX - previous.x, rect.width);
  // 鼠标左键或单指发送旋转；右键发送平移。deltaY 是屏幕方向的原始变化量。
  const deltaY = gestureDelta(event.clientY - previous.y, rect.height);
  // 如果鼠标或单指没有移动，则不发送命令，避免 UE 端收到无效操作。
  if (!deltaX && !deltaY) return;
  // 鼠标或单指手势发送旋转或平移命令
  queueCamera(mouseGesture === 'pan' ? 'camera.pan' : 'camera.rotate', deltaX, deltaY);
});

for (const eventName of ['pointerup', 'pointercancel', 'lostpointercapture']) {
  streamFrame.addEventListener(eventName, (event) => {
    const pointerEvent = event as PointerEvent;
    if (!activePointers.has(pointerEvent.pointerId)) return;
    debugLog(eventName, {
      pointerId: pointerEvent.pointerId,
      pointerType: pointerEvent.pointerType,
      activePointers: activePointers.size,
    });
    endPointer(pointerEvent.pointerId);
  });
}

streamFrame.addEventListener('wheel', (event) => {
  if (!connected || !dataChannelOpen) return;
  event.preventDefault();
  wheelAccumulator += event.deltaY;
  while (Math.abs(wheelAccumulator) >= 80) {
    // 将不同鼠标滚轮步长统一为每 80 像素一个协议缩放步。
    queueZoom(wheelAccumulator > 0 ? -1 : 1);
    wheelAccumulator += wheelAccumulator > 0 ? -80 : 80;
  }
}, { passive: false });
