import { Config, Flags, PixelStreaming, TextParameters } from '@epicgames-ps/lib-pixelstreamingfrontend-ue5.8';
import './style.css';

type CameraState = { location: number[]; rotation: number[]; fov: number };
type UEState = { sceneId: string; camera: CameraState };
type UEReply = { version: 1; type: string; requestId?: string; success?: boolean; message?: string; state?: UEState; payload?: UEState };
type Pending = { resolve: (reply: UEReply) => void; timer: number };

const $ = <T extends HTMLElement>(id: string) => document.getElementById(id) as T;
const statusDot = $('connection-dot');
const statusLabel = $('connection-label');
const placeholder = $('stream-placeholder');
const errorBox = $('stream-error');
const operationMessage = $('operation-message');
const sceneSelect = $('scene-select') as HTMLSelectElement;
const pending = new Map<string, Pending>();
let stream: PixelStreaming | undefined;
let connected = false;
let lastMessageTimer = 0;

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
    const config = new Config({ useUrlParams: true, allowedSignallingServerHosts: [location.hostname] });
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
}

function sendStep(button: HTMLElement) {
  const action = button.dataset.action;
  if (action === 'rotate' || action === 'pan') {
    void send(`camera.${action}`, { deltaX: Number(button.dataset.x), deltaY: Number(button.dataset.y) });
  } else if (action === 'reset') {
    void send('camera.reset', {});
  }
}

document.querySelectorAll<HTMLElement>('[data-action]').forEach((button) => button.addEventListener('click', () => sendStep(button)));
$('zoom-in').addEventListener('click', () => void send('camera.zoom', { steps: 1 }));
$('zoom-out').addEventListener('click', () => void send('camera.zoom', { steps: -1 }));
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
const defaultUrl = new URLSearchParams(location.search).get('ss') || `${defaultProtocol}//${location.hostname}:8888`;
($('signalling-url') as HTMLInputElement).value = defaultUrl;
setStatus('未连接', 'offline');
