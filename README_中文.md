# 海图联动控制 Pad 网页

这是配合 `DigitalNauticalChart`（Unreal Engine 5.8）使用的平板控制网页。UE 在大屏电脑上运行唯一的场景实例，Pad 通过浏览器查看同一实例的视频，并发送相机和场景操作。Pad 不会再运行一份 UE 场景，也不负责保存真实相机状态。

## 连接关系

系统里有两种通信：

```text
Pad 浏览器 -- HTTP 下载网页 --> Pad 网页服务器（开发时通常是 4173）
Pad 浏览器 -- WebSocket 信令 --> Pixel Streaming Signalling/Web Server（Player 端口通常是 80）
UE streamer -- WebSocket 信令 --> Pixel Streaming Signalling/Web Server（Streamer 端口通常是 8888）
Pad 浏览器 <====== WebRTC 视频和数据通道 ======> UE streamer
```

信令服务帮助 UE 和浏览器找到彼此并协商连接。视频不是通过 `8888` 端口连续下载，而是通过 WebRTC 媒体连接传输；控制命令和状态回执通过 Pixel Streaming 的 UI Interaction 数据通道传输。

常见端口的用途：

| 端口 | 用途 | 谁连接 |
| --- | --- | --- |
| `4173` | 本 Pad 网页的 Vite 开发服务器 | 浏览器打开网页 |
| `80` | Pixel Streaming Player/Web 端口 | Pad 浏览器连接信令，通常也由它提供默认播放器页面 |
| `8888` | Pixel Streaming Streamer 端口 | UE 连接信令服务 |
| `8889` | 可选 SFU 端口 | 使用 SFU 时才需要；首期一般不用 |

注意：`127.0.0.1` 永远代表“当前这台设备自己”。UE 在大屏电脑上时，可用 `ws://127.0.0.1:8888` 连接同机信令服务。Pad 浏览器不能把 `127.0.0.1` 当作大屏电脑地址；Pad 上的 `127.0.0.1` 指向 Pad 自己。Pad 应填写大屏电脑可从局域网访问的 IP 或主机名，例如 `ws://<大屏电脑局域网地址>:80`。

## 启动开发网页

需要安装 Node.js 20 或更新版本。在 PowerShell 中进入本目录，然后运行：

```powershell
npm install
npm run dev
```

开发服务器默认监听所有网卡的 `4173` 端口。大屏电脑本机可打开 `http://127.0.0.1:4173/`；Pad 与大屏电脑处于同一可互通局域网时，打开 `http://<大屏电脑局域网地址>:4173/`。

网页“连接设置”里的信令地址默认是当前网页主机名加 `:80`。如果 Pad 访问网页所用的主机名不能用于 Pixel Streaming 信令，可在连接设置里填写实际信令地址。也可通过 `?ss=` 覆盖，例如：

```text
http://<网页服务器>:4173/?ss=ws%3A%2F%2F<大屏电脑局域网地址>%3A80
```

UE 使用 `8888`，Pad 使用 `80`；不要把 Pad 的信令地址误填为 streamer 专用的 `8888`。

## UE 与信令服务

大屏电脑需要运行 UE 5.8 项目和兼容 UE 5.8 的 Pixel Streaming Infrastructure。UE 项目启用传统 `PixelStreaming` 插件后，Streamer 地址应指向信令服务，例如同机部署时：

```text
-PixelStreamingURL=ws://127.0.0.1:8888
```

若在 UE 编辑器里使用 Pixel Streaming 工具栏/设置连接远端信令服务，也要填 Streamer 端口 `8888`。只有网页中的 Pad Player 地址使用端口 `80`。实际部署参数以 UE 5.8 对应的 Infrastructure 配置为准。

确认 UE 日志里出现连接 Signalling Server 成功的信息，再从 Pad 网页点击“连接”。网页出现视频流仅代表视频通路已建立，不一定代表业务控制的 UI Interaction 已被 UE 收到；控制还需要 UE 场景中有接收组件、命令处理逻辑和响应回传。

## 手势操作

视频等比铺满浏览器可视区域。屏幕和 UE 画面的宽高比不一致时，画面保持居中，左右或上下超出的部分会被裁掉。

点按屏幕右侧的箭头或握住箭头向左拖动，可展开半透明控制栏。向右拖回、点击关闭按钮或按 `Esc` 即可收起。展开和收起控制栏时，视频尺寸保持不变。

- 鼠标左键拖动或单指拖动视频：旋转视角。
- 鼠标左键或单指快速双击地球：将命中区域转到画面中心并放大。后续拖动始终绕地心旋转，原命中点随地表移开。忽略视频黑边；点击天空不会改变相机。
- 鼠标右键拖动或双指拖动视频：平移视角。
- 鼠标滚轮或双指捏合：缩放。
- “恢复初始视角”：请求 UE 恢复初始相机状态。
- “当前场景”选择框：请求 UE 切换至项目允许的地图。
- “地球 / 海温 / 盐度”数据视图按钮：向当前 UE 地图发送 `view.set` 显示模式请求；这不是地图切换。

视图按钮有三个固定 ID：`Earth`、`SeaTemp`、`Salt`。UE 的状态还需提供布尔字段 `viewAvailable`，明确表示当前地图是否支持这些视图。只有已连接且最近一次 UE 状态中的 `viewAvailable` 为 `true` 时按钮才可用；字段缺失或为 `false` 时禁用。断线/重连期间会先禁用，等新的 `state.get` 状态回来后再决定是否开放。点击只发送请求，不会在网页本地提前标记选中；只有收到 UE 的 `state.viewId` 后才会更新按钮高亮。UE 返回失败时，高亮仍保持原来的实际视图，并在页面显示失败原因。

屏幕坐标定义：`clientX` 向右增大，`clientY` 向下增大。网页把拖动距离按视频区域宽高换算成 `[-1, 1]` 的相对值，`deltaY` 保持屏幕坐标定义（向下为正）传给 UE；旋转的俯仰方向由 UE 控制适配层处理。双指平移使用双指中心点的移动量；双指间距变化触发缩放。

## 控制协议

所有控制请求都通过 Pixel Streaming UI Interaction 数据通道发送，不额外建立业务 WebSocket。请求携带协议版本和唯一 `requestId`，用于将 UE 回复对应到发起的操作。

```json
{
  "version": 1,
  "type": "camera.rotate",
  "requestId": "浏览器生成的唯一编号",
  "payload": { "deltaX": 0.1, "deltaY": 0.1 }
}
```

首期命令：

| `type` | 参数 | 作用 |
| --- | --- | --- |
| `state.get` | 空对象 `{}` | 请求 UE 当前地图和相机状态 |
| `camera.rotate` | `deltaX`、`deltaY`，各在 `[-1,1]` | 按相对拖动量旋转 |
| `camera.pan` | `deltaX`、`deltaY`，各在 `[-1,1]` | 按相对拖动量平移 |
| `camera.zoom` | 整数 `steps`，范围 `[-4,4]` 且非零 | 正数放大，负数缩小 |
| `camera.focus` | 数字 `u`、`v`，各在 `[0,1]` | 完整视频左上角为原点，点选放大 |
| `camera.reset` | 空对象 `{}` | 恢复 UE 记录的初始视角 |
| `scene.set` | `sceneId` | 请求切换白名单里的地图 |
| `view.set` | `viewId` 为 `Earth`、`SeaTemp` 或 `Salt` | 切换当前地图内的数据显示视图，不切换地图 |

UE 是状态唯一来源。页面发送操作后不会自行假设相机或视图已改变，而是等待 `command.result` 中的状态或 UE 广播的 `state.update`。其中 `sceneId` 表示当前地图，`viewId` 表示该地图当前的数据视图，两者用途不同。页面重连后自动发送 `state.get`。如果 UE 在 5 秒内没有回执，网页显示“等待 UE 响应超时”。

例如 UE 当前返回海温视图，且当前地图支持数据视图时，状态中应包含：

```json
{
  "sceneId": "Earth",
  "viewId": "SeaTemp",
  "viewAvailable": true,
  "camera": {
    "location": [0, 0, 0],
    "rotation": [0, 0, 0],
    "fov": 90
  }
}
```

Pad 使用 `viewId` 选择并高亮“海温”按钮；它不会因此调用 `scene.set` 或切换到另一张 UE 地图。

拖动和缩放可能产生很高频率的事件。页面只允许一个业务请求等待回执；等待期间的同类型相机变化会合并，完成后再发出，避免数据通道被大量小消息挤满。

## 代码入口

- `index.html`：网页结构，包含视频容器、状态栏、地图选择、地球/海温/盐度视图按钮、复位按钮和连接设置。
- `src/main.ts`：Pixel Streaming 初始化、消息协议、状态回执、相机/触摸手势处理。
- `src/cameraInput.ts`：视频内容矩形、双击判定、相邻增量合并和协议分包。超出每包 4 步的部分继续发，反向操作保持顺序。
- `src/controlDrawer.ts` 负责控制栏的展开、收起和拉手拖动。
- `src/style.css`：Pad 与桌面网页样式。
- `vite.config.ts`：开发和预览服务器监听地址及端口。
- `package.json`：依赖和 `dev`、`build`、`preview`、`test` 命令。

## 初学者怎么改

建议每次只改一个行为，保存后先运行 `npm run build` 看 TypeScript 是否仍通过，再在浏览器测试。

- **调整拖动灵敏度**：只在 UE 的 `UEarthCameraInput` 调整。Pad 按视频原始比例和实际 `object-fit` 还原完整画面，再按宽高归一化，不附加速度系数。视频样式保持 `object-position: center`。
- **调整旋转、平移手势**：在 `src/main.ts` 找 `pointerdown` 和 `pointermove` 事件处理。鼠标左键或单指对应 `camera.rotate`；右键或两指中心移动对应 `camera.pan`。普通屏幕坐标中 `clientY` 向下增大，当前 `deltaY` 保持这个定义，俯仰方向由 UE 端负责解释，不要两端同时改符号。
- **捏合和滚轮缩放**：`queueZoom` 只接收相对步数。滚轮按 100 CSS 像素、3 行或 1 页折算一步。正数放大、负数缩小。Earth 改变臂长，FOV 不代表缩放倍率。
- **请求合并和超时**：`enqueue` 和 `drain` 按顺序发送，间隔至少 36 毫秒。`send` 负责唯一 `requestId`、等待响应和 5 秒超时。仅对明确的 `rate_limited` 用新 ID 重试，超时不重放。
- **修改默认信令服务地址**：`src/main.ts` 底部的 `defaultUrl` 由当前网页主机和 Player 端口 `80` 生成。只需连接另一台机器时，优先在页面“连接设置”填地址，或使用 `?ss=`，不要把某台电脑的固定 IP 写进源码。UE streamer 的 `8888` 与浏览器 Player 的 `80` 用途不同。
- **修改页面标题、操作提示文字和控件**：结构和可见中文主要在 `index.html`。比如手势提示段落在 `.gesture-section`，状态文本有 `connection-label`、`state-badge` 等 id。修改后确认移动端不挤压或遮挡视频。
- **增加或修改 UE 数据视图选项**：`index.html` 中的按钮使用 `data-view-id`；`src/main.ts` 会发送 `view.set`。每个 ID 必须与 UE 白名单完全一致；网页只根据 UE 返回的 `state.viewId` 设置按钮高亮，并且只在 UE 明确回传 `viewAvailable: true` 时启用这些按钮。
- **侧栏背景透明度**：在 `src/style.css` 的 `:root` 中调整 `--glass: rgb(13 26 30 / 74%)`。百分比越低，背景越透明；侧栏和拉手共用这个值，文字、按钮不受影响。
- **修改颜色、间距、字体和移动端布局**：在 `src/style.css` 改样式；Pad 断点在 `max-width:700px`，横屏矮窗口规则在 `orientation:landscape` 媒体查询里。
- **理解 UE 如何反馈状态**：`onReply` 负责 JSON 解析和 requestId 对应，`updateState` 只把 UE 返回的状态显示出来。真正的相机和场景数据在 UE 端；不要在网页上直接伪造“已同步”或自行保存一套权威视角。

## 构建和测试

```powershell
npm run build
npm test
```

`npm run build` 执行 TypeScript 检查并生成 `dist/`。`npm test` 使用 Vitest；如果项目还没有 `*.test.ts` 或 `*.spec.ts` 文件，Vitest 会报告未找到测试文件。

生产部署时，将 `dist/` 放到可被 Pad 访问的静态 Web 服务器上，并在连接设置里填写 Pixel Streaming Player 信令地址。生产网页和信令服务可以是不同主机，所以要分别确认网页 HTTP 地址与 Player WebSocket 地址。

## 调试步骤

1. 确认 Pad 能打开网页地址（开发时默认 `4173`）。
2. 确认 Pixel Streaming Signalling/Web Server 正在监听 Player 端口（默认 `80`）和 Streamer 端口（默认 `8888`）。
3. UE 日志应显示连接到 Streamer 端口；Pad 页面地址应是 Player 端口。
4. 先确认 Pad 页面状态变为“已连接”，并且能看到实时视频。
5. 页面收到视频但 `UE 当前状态` 仍是“待同步”时，检查 UE 是否收到 `state.get` UI Interaction，以及 Pixel Streaming 输入组件是否注册并绑定事件。
6. `command.result` 超时意味着该 requestId 没有收到 UE 回复。检查 UE 输入事件日志、JSON 命令名称/参数、UE 响应发送，以及 Pad 是否监听 Pixel Streaming response。
7. 页面有结果但画面不动时，检查 UE 相机命令是否真的作用于当前相机 Pawn/控制器。蓝图控制逻辑和 C++ 适配必须使用一致的相机状态入口。
8. 视频黑屏或 Player 一直连接时，检查浏览器和 UE 之间的 WebRTC UDP 媒体路径、公司 Wi-Fi/VLAN、防火墙以及是否需要 STUN/TURN。

## 常见问题

### Pad 连上视频了，但状态一直待同步

视频和业务控制是不同的数据通道用途。视频已通不代表 UE 收到了 `emitUIInteraction`。先确认 UI Interaction 数据通道打开、UE 的 `UPixelStreamingInput` 或等效接收入口已注册，并检查 UE 是否记录 `state.get`。

### 一直显示等待 UE 响应超时

前端按 `requestId` 等待匹配的回复。检查 UE 是否发出 `command.result`，回复是否通过 Pixel Streaming response API 发回，以及消息 JSON 中是否保留了相同 `requestId`。

### Pad 填了 `127.0.0.1` 但访问不到 UE

Pad 的 `127.0.0.1` 是 Pad 自己。请填写大屏电脑在当前 Wi-Fi/VLAN 上的局域网地址。大屏电脑的防火墙和网络策略也需要允许 Pad 访问 Player 端口及 WebRTC 媒体流量。

### 视频已正常，但控制方向或场景不对

Pad 只传相对手势和场景 ID，不知道 UE 蓝图实际怎样旋转相机。先核实 UE 对 `deltaY` 的正负约定，再检查命令是否调用现有相机控制逻辑。不要在 Pad 和 UE 两边重复翻转方向。

### 多台 Pad 同时接入

当前控制接口没有完成按浏览器身份授权或单控制端租约。Pixel Streaming 业务响应可能广播给同一 streamer 的客户端。正式使用前限制为一个受信任 Pad，或先实现并验证身份识别和控制权管理。

## 安全提示

首期仅部署在公司可信局域网，并限制网页、信令和 WebRTC 访问范围。不要把测试服务直接暴露到公网。当前代码没有 Pad 身份认证或多客户端控制租约。
