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

Open `http://<web-host>:4173` on the Pad. Use **连接设置** to enter the Pixel Streaming signalling URL, for example `ws://<ue-host>:8888`, then tap **连接**. On an HTTPS deployment, use `wss://`.

For a static production build:

```powershell
npm run build
npm run preview
```

The default signalling address is derived from the page hostname and port 8888. It can be overridden with `?ss=ws%3A%2F%2F<ue-host>%3A8888`. No host IP is embedded in source.

## Controls

The page sends protocol v1 requests over Pixel Streaming `emitUIInteraction`. It disables remote mouse, keyboard, and touch pass-through so only the explicit control buttons send business commands. UI state is updated from UE responses; reconnect triggers `state.get` after WebRTC connects.

The page does not implement user authentication or a control lease. Keep signalling and page hosting limited to the company LAN until UE-side control authorization is in place.
