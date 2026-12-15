# Pad Cooperative Control

Touch-first web client for the DigitalNauticalChart UE 5.8 Pixel Streaming session.

## Requirements

- Node.js 20 or newer.
- UE 5.8 Pixel Streaming app and its matching UE5.8 Signalling/Web Server reachable from the Pad.
- The browser and UE server must be on a network that allows WebRTC media traffic.

## Start the page

```powershell
npm install
npm run dev
```

Open `http://<web-host>:4173` on the Pad. Use **连接设置** to enter the Pixel Streaming player/signalling URL, for example `ws://<ue-host>:80`, then tap **连接**. The UE streamer uses port `8888`; the browser/player uses port `80`. On an HTTPS deployment, use `wss://`.

For a static production build:

```powershell
npm run build
npm run preview
```

The default player/signalling address is derived from the page hostname and port 80. It can be overridden with `?ss=ws%3A%2F%2F<ue-host>%3A80`. No host IP is embedded in source.

## Controls

The video fills the browser viewport and crops equally on opposite sides when aspect ratios differ. Tap the arrow on the right edge or drag it left to open the translucent controls. Drag it back, use the close button, or press `Esc` to hide the controls. The video stays the same size throughout.

The page sends protocol v1 requests over Pixel Streaming `emitUIInteraction`. The UE stream's video surface is the control surface: left-button/one-finger drag rotates, right-button/two-finger drag pans, and mouse wheel/two-finger pinch zooms. Requests are merged while a previous request is in flight. The page disables Pixel Streaming's raw mouse, keyboard, and touch pass-through so only these explicit gestures send business commands. UI state is updated from UE responses; reconnect triggers `state.get` after WebRTC connects.

The page does not implement user authentication or a control lease. Keep signalling and page hosting limited to the company LAN until UE-side control authorization is in place.
