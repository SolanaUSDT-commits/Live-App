'use strict';

const path = require('node:path');
const crypto = require('node:crypto');
const http = require('node:http');
const express = require('express');
const { Server } = require('socket.io');

// Optional Telegram notifications. Set these environment variables in Render,
// or replace the empty fallbacks here for a private, self-managed deployment.
const TELEGRAM_BOT_TOKEN = process.env.TELEGRAM_BOT_TOKEN || '';
const TELEGRAM_CHAT_ID = process.env.TELEGRAM_CHAT_ID || '';

const PORT = Number(process.env.PORT) || 3000;
const PUBLIC_DIR = path.join(__dirname, 'public');
const VIEWER_PASSCODE = process.env.VIEWER_PASSCODE || '';
const VIEWER_COOKIE = 'viewer_session';
const VIEWER_SESSION_TTL_MS = 12 * 60 * 60 * 1000;
const COOKIE_IS_SECURE = process.env.NODE_ENV === 'production' || process.env.RENDER === 'true';
const MAX_LOGIN_ATTEMPTS = 10;
const LOGIN_WINDOW_MS = 15 * 60 * 1000;

const app = express();
app.disable('x-powered-by');
app.set('trust proxy', 1);

app.use((req, res, next) => {
  res.setHeader('X-Content-Type-Options', 'nosniff');
  res.setHeader('Referrer-Policy', 'no-referrer');
  res.setHeader('Permissions-Policy', 'camera=(self), microphone=(self), display-capture=(self)');
  res.setHeader(
    'Content-Security-Policy',
    "default-src 'self'; script-src 'self' 'unsafe-inline'; style-src 'self' 'unsafe-inline'; " +
      "connect-src 'self' ws: wss:; media-src 'self' blob:; img-src 'self' data:; " +
      "object-src 'none'; base-uri 'self'; frame-ancestors 'none'; form-action 'self'"
  );
  next();
});
app.use(express.urlencoded({ extended: false, limit: '8kb' }));

const server = http.createServer(app);
const io = new Server(server, {
  pingInterval: 25000,
  pingTimeout: 30000,
  maxHttpBufferSize: 1e6,
});

// All active publishers and viewer logins live in memory. Restarting this
// process intentionally ends every session and invalidates every viewer login.
const publishers = new Map();
const viewerSessions = new Map();
const viewerSocketsByToken = new Map();
const loginAttempts = new Map();

function htmlEscape(value) {
  return String(value).replace(/[&<>"']/g, (char) => ({
    '&': '&amp;',
    '<': '&lt;',
    '>': '&gt;',
    '"': '&quot;',
    "'": '&#39;',
  })[char]);
}

function readCookie(header, name) {
  if (!header) return '';
  for (const part of header.split(';')) {
    const separator = part.indexOf('=');
    if (separator < 0) continue;
    if (part.slice(0, separator).trim() !== name) continue;
    const rawValue = part.slice(separator + 1).trim();
    try {
      return decodeURIComponent(rawValue);
    } catch {
      return rawValue;
    }
  }
  return '';
}

function setViewerCookie(res, token) {
  const flags = [
    `${VIEWER_COOKIE}=${encodeURIComponent(token)}`,
    'Path=/',
    'HttpOnly',
    'SameSite=Strict',
    `Max-Age=${Math.floor(VIEWER_SESSION_TTL_MS / 1000)}`,
  ];
  if (COOKIE_IS_SECURE) flags.push('Secure');
  res.setHeader('Set-Cookie', flags.join('; '));
}

function clearViewerCookie(res) {
  const flags = [`${VIEWER_COOKIE}=`, 'Path=/', 'HttpOnly', 'SameSite=Strict', 'Max-Age=0'];
  if (COOKIE_IS_SECURE) flags.push('Secure');
  res.setHeader('Set-Cookie', flags.join('; '));
}

function revokeViewerSession(token) {
  if (!token) return;
  viewerSessions.delete(token);
  const socketIds = [...(viewerSocketsByToken.get(token) || [])];
  viewerSocketsByToken.delete(token);
  for (const socketId of socketIds) {
    io.sockets.sockets.get(socketId)?.disconnect(true);
  }
}

function hasActiveViewerSession(token) {
  if (!token) return false;
  const record = viewerSessions.get(token);
  if (!record) return false;
  if (record.expiresAt <= Date.now()) {
    revokeViewerSession(token);
    return false;
  }
  return true;
}

function constantTimeEqual(leftValue, rightValue) {
  const left = Buffer.from(String(leftValue), 'utf8');
  const right = Buffer.from(String(rightValue), 'utf8');
  if (left.length !== right.length) {
    // Keep a timing-safe comparison in the unequal-length case as well.
    const padded = Buffer.alloc(left.length);
    crypto.timingSafeEqual(left, padded);
    return false;
  }
  return crypto.timingSafeEqual(left, right);
}

function loginPage(message = '') {
  const missingPasscode = !VIEWER_PASSCODE;
  const notice = missingPasscode
    ? 'Viewer access is not configured yet. Set VIEWER_PASSCODE in the service environment, then restart the app.'
    : message;
  const noticeHtml = notice
    ? `<div class="notice ${missingPasscode ? 'setup' : ''}" role="alert">${htmlEscape(notice)}</div>`
    : '';
  return `<!doctype html>
<html lang="en">
<head>
  <meta charset="utf-8">
  <meta name="viewport" content="width=device-width, initial-scale=1">
  <meta name="theme-color" content="#0c1014">
  <title>Viewer access · Live Session</title>
  <style>
    :root{color-scheme:dark;--bg:#0c1014;--panel:#151b21;--line:#28323b;--text:#edf2f6;--muted:#9aa8b4;--orange:#ff782e}
    *{box-sizing:border-box}body{margin:0;min-height:100vh;display:grid;place-items:center;padding:24px;background:radial-gradient(ellipse at 50% 0%,#1b2932 0,transparent 48%),var(--bg);font:15px/1.5 system-ui,-apple-system,Segoe UI,sans-serif;color:var(--text)}
    main{width:min(100%,440px);padding:34px;border:1px solid var(--line);border-radius:20px;background:rgba(21,27,33,.96);box-shadow:0 24px 80px #0008}
    .mark{display:inline-flex;align-items:center;gap:9px;color:#ffb083;font-size:12px;font-weight:800;letter-spacing:.16em;text-transform:uppercase}.dot{width:9px;height:9px;border-radius:50%;background:var(--orange);box-shadow:0 0 16px #ff782e88}
    h1{margin:22px 0 7px;font-size:29px;line-height:1.1;letter-spacing:-.04em}.sub{margin:0 0 24px;color:var(--muted)}label{display:block;margin-bottom:8px;font-size:13px;font-weight:700}
    input{width:100%;padding:14px 15px;border:1px solid #35414b;border-radius:10px;background:#0c1116;color:var(--text);font:inherit;outline:none}input:focus{border-color:#ff9b68;box-shadow:0 0 0 3px #ff782e24}
    button{width:100%;margin-top:14px;padding:13px 16px;border:0;border-radius:10px;background:var(--orange);color:#1c130e;font:800 14px system-ui;cursor:pointer}button:disabled{opacity:.42;cursor:not-allowed}
    .notice{margin:0 0 18px;padding:11px 13px;border:1px solid #7e3838;border-radius:9px;background:#3b1e20;color:#ffb8ad;font-size:13px}.notice.setup{border-color:#695332;background:#302919;color:#f1d7a7}
    .foot{margin:18px 0 0;color:#768591;font-size:12px}
  </style>
</head>
<body>
  <main>
    <div class="mark"><span class="dot"></span> Live Session · Control Room</div>
    <h1>Viewer access</h1>
    <p class="sub">Enter the operator passcode to open the private live-session dashboard.</p>
    ${noticeHtml}
    <form action="/viewer/login" method="post">
      <label for="passcode">Operator passcode</label>
      <input id="passcode" name="passcode" type="password" autocomplete="current-password" required autofocus ${missingPasscode ? 'disabled' : ''}>
      <button type="submit" ${missingPasscode ? 'disabled' : ''}>Unlock dashboard</button>
    </form>
    <p class="foot">Media is delivered live over WebRTC. This service does not save video files.</p>
  </main>
</body>
</html>`;
}

function loginWindowFor(ip) {
  const now = Date.now();
  let record = loginAttempts.get(ip);
  if (!record || record.resetAt <= now) {
    record = { count: 0, resetAt: now + LOGIN_WINDOW_MS };
    loginAttempts.set(ip, record);
  }
  return record;
}

function safeSessionId(value) {
  const raw = typeof value === 'string' ? value : '';
  const cleaned = raw
    .normalize('NFKC')
    .replace(/[^a-zA-Z0-9._-]/g, '-')
    .replace(/-+/g, '-')
    .replace(/^[.-]+|[.-]+$/g, '')
    .slice(0, 64);
  return cleaned || `session-${crypto.randomBytes(3).toString('hex')}`;
}

function makeSessionList() {
  return [...publishers.values()].map((session) => ({
    publisherId: session.publisherId,
    sessionId: session.sessionId,
    startedAt: session.startedAt,
    hasCamera: session.hasCamera,
    hasAudio: session.hasAudio,
    hasScreen: session.hasScreen,
    viewerCount: session.viewers.size,
    state: 'live',
  }));
}

function broadcastSessions() {
  io.to('viewer-dashboard').emit('sessions:update', makeSessionList());
}

function cleanStreamKinds(value) {
  const result = {};
  if (!value || typeof value !== 'object' || Array.isArray(value)) return result;
  for (const [streamId, kind] of Object.entries(value).slice(0, 8)) {
    if (typeof streamId === 'string' && streamId.length <= 128 && (kind === 'camera' || kind === 'screen')) {
      result[streamId] = kind;
    }
  }
  return result;
}

function validDescription(description, expectedType) {
  return Boolean(
    description &&
    description.type === expectedType &&
    typeof description.sdp === 'string' &&
    description.sdp.length > 0 &&
    description.sdp.length <= 120000
  );
}

function cleanCandidate(candidate) {
  if (!candidate || typeof candidate !== 'object' || typeof candidate.candidate !== 'string') return null;
  if (candidate.candidate.length > 4096) return null;
  const result = { candidate: candidate.candidate };
  if (typeof candidate.sdpMid === 'string') result.sdpMid = candidate.sdpMid.slice(0, 128);
  if (typeof candidate.sdpMLineIndex === 'number') result.sdpMLineIndex = candidate.sdpMLineIndex;
  if (typeof candidate.usernameFragment === 'string') result.usernameFragment = candidate.usernameFragment.slice(0, 128);
  return result;
}

function safeAck(ack, payload) {
  if (typeof ack === 'function') ack(payload);
}

async function notifyTelegram(action, session) {
  if (!TELEGRAM_BOT_TOKEN || !TELEGRAM_CHAT_ID || typeof fetch !== 'function') return;
  const message = action === 'started'
    ? `🔴 Live session started\nSession ID: ${session.sessionId}\nStarted: ${new Date(session.startedAt).toISOString()}`
    : `✅ Live session ended\nSession ID: ${session.sessionId}\nEnded: ${new Date(session.endedAt).toISOString()}`;
  try {
    const response = await fetch(`https://api.telegram.org/bot${TELEGRAM_BOT_TOKEN}/sendMessage`, {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({
        chat_id: TELEGRAM_CHAT_ID,
        text: message,
        disable_web_page_preview: true,
      }),
      signal: AbortSignal.timeout(5000),
    });
    if (!response.ok) console.error(`Telegram notification failed with HTTP ${response.status}.`);
  } catch (error) {
    console.error(`Telegram notification failed: ${error.message}`);
  }
}

function finishPublisher(publisherId) {
  const session = publishers.get(publisherId);
  if (!session) return null;
  publishers.delete(publisherId);
  session.endedAt = Date.now();
  for (const viewerId of session.viewers) {
    io.to(viewerId).emit('session:ended', {
      publisherId: session.publisherId,
      sessionId: session.sessionId,
    });
  }
  session.viewers.clear();
  broadcastSessions();
  void notifyTelegram('ended', session);
  return session;
}

function assertViewerSocket(socket, ack) {
  if (socket.data.role !== 'viewer' || !hasActiveViewerSession(socket.data.viewerToken)) {
    safeAck(ack, { ok: false, error: 'unauthorized' });
    socket.disconnect(true);
    return false;
  }
  return true;
}

function buildIceServers() {
  const iceServers = [{ urls: 'stun:stun.l.google.com:19302' }];
  const turnUrls = String(process.env.TURN_URL || '')
    .split(',')
    .map((url) => url.trim())
    .filter(Boolean);
  if (turnUrls.length) {
    const turnServer = { urls: turnUrls };
    if (process.env.TURN_USERNAME) turnServer.username = process.env.TURN_USERNAME;
    if (process.env.TURN_CREDENTIAL) turnServer.credential = process.env.TURN_CREDENTIAL;
    iceServers.push(turnServer);
  }
  return iceServers;
}

app.get('/healthz', (req, res) => {
  res.setHeader('Cache-Control', 'no-store');
  res.json({ ok: true });
});

app.get('/api/rtc-config', (req, res) => {
  res.setHeader('Cache-Control', 'no-store');
  res.json({ iceServers: buildIceServers() });
});

app.get('/', (req, res) => {
  res.setHeader('Cache-Control', 'no-store');
  res.sendFile(path.join(PUBLIC_DIR, 'index.html'));
});

app.get('/viewer', (req, res) => {
  const token = readCookie(req.headers.cookie, VIEWER_COOKIE);
  if (!hasActiveViewerSession(token)) {
    if (token) clearViewerCookie(res);
    res.setHeader('Cache-Control', 'no-store');
    return res.status(200).send(loginPage());
  }
  res.setHeader('Cache-Control', 'no-store');
  return res.sendFile(path.join(PUBLIC_DIR, 'viewer.html'));
});

app.post('/viewer/login', (req, res) => {
  const ip = req.ip || req.socket.remoteAddress || 'unknown';
  const attempt = loginWindowFor(ip);
  if (attempt.count >= MAX_LOGIN_ATTEMPTS) {
    res.setHeader('Retry-After', String(Math.max(1, Math.ceil((attempt.resetAt - Date.now()) / 1000))));
    return res.status(429).send(loginPage('Too many attempts. Please wait a few minutes and try again.'));
  }
  if (!VIEWER_PASSCODE) {
    return res.status(503).send(loginPage('Viewer access is not configured.'));
  }
  const submitted = typeof req.body.passcode === 'string' ? req.body.passcode : '';
  if (!constantTimeEqual(submitted, VIEWER_PASSCODE)) {
    attempt.count += 1;
    return res.status(401).send(loginPage('That passcode was not accepted. Please try again.'));
  }

  loginAttempts.delete(ip);
  const token = crypto.randomBytes(32).toString('hex');
  viewerSessions.set(token, { expiresAt: Date.now() + VIEWER_SESSION_TTL_MS });
  setViewerCookie(res, token);
  return res.redirect(303, '/viewer');
});

app.post('/viewer/logout', (req, res) => {
  const token = readCookie(req.headers.cookie, VIEWER_COOKIE);
  revokeViewerSession(token);
  clearViewerCookie(res);
  res.setHeader('Cache-Control', 'no-store');
  return res.redirect(303, '/viewer');
});

app.use((req, res) => {
  res.status(404).type('text/plain').send('Not found');
});

io.on('connection', (socket) => {
  socket.data.role = 'guest';

  socket.on('publisher:start', (payload = {}, ack) => {
    if (socket.data.role !== 'guest' || publishers.has(socket.id)) {
      return safeAck(ack, { ok: false, error: 'This connection cannot start another session.' });
    }
    const session = {
      publisherId: socket.id,
      sessionId: safeSessionId(payload.sessionId),
      startedAt: Date.now(),
      hasCamera: payload.hasCamera === true,
      hasAudio: payload.hasAudio === true,
      hasScreen: false,
      viewers: new Set(),
    };
    socket.data.role = 'publisher';
    publishers.set(socket.id, session);
    safeAck(ack, { ok: true, publisherId: socket.id, sessionId: session.sessionId, startedAt: session.startedAt });
    broadcastSessions();
    void notifyTelegram('started', session);
  });

  socket.on('publisher:media-update', (payload = {}) => {
    if (socket.data.role !== 'publisher') return;
    const session = publishers.get(socket.id);
    if (!session) return;
    session.hasScreen = payload.hasScreen === true;
    session.screenStreamId = session.hasScreen && typeof payload.screenStreamId === 'string'
      ? payload.screenStreamId.slice(0, 128)
      : null;
    broadcastSessions();
  });

  socket.on('publisher:stop', (ack) => {
    if (socket.data.role === 'publisher') finishPublisher(socket.id);
    safeAck(ack, { ok: true });
  });

  socket.on('viewer:join', (ack) => {
    if (socket.data.role === 'publisher') {
      return safeAck(ack, { ok: false, error: 'This connection is already publishing.' });
    }
    const token = readCookie(socket.handshake.headers.cookie, VIEWER_COOKIE);
    if (!hasActiveViewerSession(token)) {
      safeAck(ack, { ok: false, error: 'unauthorized' });
      socket.disconnect(true);
      return;
    }
    socket.data.role = 'viewer';
    socket.data.viewerToken = token;
    socket.join('viewer-dashboard');
    if (!viewerSocketsByToken.has(token)) viewerSocketsByToken.set(token, new Set());
    viewerSocketsByToken.get(token).add(socket.id);
    safeAck(ack, { ok: true, sessions: makeSessionList() });
  });

  socket.on('viewer:subscribe', (payload = {}, ack) => {
    if (!assertViewerSocket(socket, ack)) return;
    const publisherId = typeof payload.publisherId === 'string' ? payload.publisherId : '';
    const session = publishers.get(publisherId);
    if (!session) return safeAck(ack, { ok: false, error: 'Session is no longer active.' });
    if (!session.viewers.has(socket.id)) {
      session.viewers.add(socket.id);
      io.to(publisherId).emit('publisher:viewer-joined', {
        viewerId: socket.id,
        sessionId: session.sessionId,
      });
      broadcastSessions();
    }
    safeAck(ack, { ok: true });
  });

  socket.on('viewer:unsubscribe', (payload = {}) => {
    if (!assertViewerSocket(socket)) return;
    const session = publishers.get(typeof payload.publisherId === 'string' ? payload.publisherId : '');
    if (!session || !session.viewers.delete(socket.id)) return;
    io.to(session.publisherId).emit('publisher:viewer-left', { viewerId: socket.id });
    broadcastSessions();
  });

  socket.on('signal:offer', (payload = {}) => {
    if (socket.data.role !== 'publisher') return;
    const session = publishers.get(socket.id);
    const viewerId = typeof payload.targetId === 'string' ? payload.targetId : '';
    if (!session || !session.viewers.has(viewerId) || !validDescription(payload.description, 'offer')) return;
    io.to(viewerId).emit('webrtc:offer', {
      publisherId: socket.id,
      sessionId: session.sessionId,
      description: payload.description,
      streamKinds: cleanStreamKinds(payload.streamKinds),
    });
  });

  socket.on('signal:answer', (payload = {}) => {
    if (!assertViewerSocket(socket)) return;
    const publisherId = typeof payload.publisherId === 'string' ? payload.publisherId : '';
    const session = publishers.get(publisherId);
    if (!session || !session.viewers.has(socket.id) || !validDescription(payload.description, 'answer')) return;
    io.to(publisherId).emit('webrtc:answer', { viewerId: socket.id, description: payload.description });
  });

  socket.on('signal:candidate', (payload = {}) => {
    const candidate = cleanCandidate(payload.candidate);
    if (!candidate) return;

    if (socket.data.role === 'publisher') {
      const session = publishers.get(socket.id);
      const viewerId = typeof payload.targetId === 'string' ? payload.targetId : '';
      if (!session || !session.viewers.has(viewerId)) return;
      io.to(viewerId).emit('webrtc:candidate', { publisherId: socket.id, candidate });
      return;
    }

    if (!assertViewerSocket(socket)) return;
    const publisherId = typeof payload.publisherId === 'string' ? payload.publisherId : '';
    const session = publishers.get(publisherId);
    if (!session || !session.viewers.has(socket.id)) return;
    io.to(publisherId).emit('webrtc:candidate', { viewerId: socket.id, candidate });
  });

  socket.on('disconnect', () => {
    if (socket.data.role === 'publisher') finishPublisher(socket.id);

    if (socket.data.role === 'viewer') {
      let changed = false;
      for (const session of publishers.values()) {
        if (session.viewers.delete(socket.id)) {
          changed = true;
          io.to(session.publisherId).emit('publisher:viewer-left', { viewerId: socket.id });
        }
      }
      const token = socket.data.viewerToken;
      const tokenSockets = viewerSocketsByToken.get(token);
      if (tokenSockets) {
        tokenSockets.delete(socket.id);
        if (tokenSockets.size === 0) viewerSocketsByToken.delete(token);
      }
      if (changed) broadcastSessions();
    }
  });
});

const expirySweep = setInterval(() => {
  const now = Date.now();
  for (const [token, record] of viewerSessions) {
    if (record.expiresAt <= now) revokeViewerSession(token);
  }
  for (const [ip, record] of loginAttempts) {
    if (record.resetAt <= now) loginAttempts.delete(ip);
  }
}, 60 * 1000);
expirySweep.unref?.();

server.listen(PORT, '0.0.0.0', () => {
  console.log(`Live Session Capture listening on 0.0.0.0:${PORT}`);
  if (!VIEWER_PASSCODE) console.warn('VIEWER_PASSCODE is not set; the viewer dashboard is locked until configured.');
});
