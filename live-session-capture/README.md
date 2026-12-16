# Consent-Based Live Session Capture

A small Express + Socket.IO + WebRTC app with a consent-first visitor page (`/`) and passcode-protected operator dashboard (`/viewer`). It uses no database; active sessions and viewer logins live in process memory.

## What it does

- The visitor sees the recording/streaming notice before capture starts and must click **Start Live Session**.
- Camera and microphone access is requested only after that click. The browser permission prompt is still required.
- The visitor can optionally share a screen after the camera session starts; screen sharing is off by default and uses the browser's native picker.
- A fixed **LIVE / REC** bar, elapsed timer, and **Stop Session** button remain visible during the session.
- Each active visitor publishes a WebRTC feed to authorized dashboard viewers. Tiles show the session ID from `?s=...`, connection state, optional screen, duration, and an inbound audio-level meter.
- Optional Telegram messages are sent when a session starts or ends if both Telegram settings are configured.

## Run locally

Requires Node.js 18.17 or newer.

```sh
npm install
VIEWER_PASSCODE='choose-a-long-private-passcode' npm start
```

Open `http://localhost:3000/?s=demo-001` as a visitor and `http://localhost:3000/viewer` as the operator. Camera and microphone APIs require HTTPS in production (localhost is allowed by modern browsers).

## Deploy to Render

This project includes `render.yaml` for a Render Web Service.

1. Push the project to a Git repository and create a Blueprint/Web Service from it.
2. Set the required `VIEWER_PASSCODE` secret in the Render environment. The dashboard remains locked if it is missing.
3. Optionally set `TELEGRAM_BOT_TOKEN` and `TELEGRAM_CHAT_ID` for operator notifications.
4. Optionally configure a TURN service with `TURN_URL`, `TURN_USERNAME`, and `TURN_CREDENTIAL` for better connectivity on restrictive networks. The app has a public STUN fallback; TURN is recommended for production reliability.
5. Deploy. Use `https://YOUR-SERVICE.onrender.com/?s=your-session-id` for visitors and `https://YOUR-SERVICE.onrender.com/viewer` for the operator.

`PORT` is supplied by Render. The server binds to `0.0.0.0` and supports Socket.IO's WebSocket/polling transports.

## Privacy and deployment notes

- This project does **not** create or store a recording file. Media tracks are captured in the visitor's browser and streamed to the dashboard through WebRTC; the server handles signaling and keeps session metadata in memory. The consent wording uses “record” to describe camera/microphone capture. If persistent recordings are required, add explicit retention, access, consent, and deletion controls before deploying that feature.
- Stopping a session closes its media tracks and peer connections. A visitor disconnect also removes the session. Restarting the server ends all sessions and invalidates viewer logins.
- `/viewer` requires the `VIEWER_PASSCODE` environment variable. Login uses an HttpOnly, SameSite=Strict cookie, a 12-hour in-memory session, and a basic per-IP attempt limit. Keep the passcode private and use HTTPS.
- Signaling, session state, and viewer authentication are in memory. Deploy a single Render instance unless you add shared state and a Socket.IO adapter; multiple instances would not share sessions.
- Publishing uses one peer connection per viewer. This simple mesh design is intended for small sessions; use an SFU for larger audiences.
- TURN credentials returned to browsers are visible to those browsers. Prefer short-lived TURN credentials if your TURN provider supports them.

## Configuration

| Variable | Required | Purpose |
| --- | --- | --- |
| `VIEWER_PASSCODE` | Yes | Protects the operator dashboard. |
| `PORT` | Render supplies it | HTTP listener port; defaults to `3000` locally. |
| `TELEGRAM_BOT_TOKEN` | No | Telegram Bot API token for start/end notices. |
| `TELEGRAM_CHAT_ID` | No | Destination chat for start/end notices. |
| `TURN_URL` | No | One or more comma-separated TURN URLs. |
| `TURN_USERNAME` | No | TURN username, if required. |
| `TURN_CREDENTIAL` | No | TURN credential, if required. |
