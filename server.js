const express = require('express');
const path = require('path');
const { Worker } = require('worker_threads');

const app = express();
app.set('trust proxy', true); // Required to read real client IP behind Render's proxy
app.use(express.json());
app.use(express.static(path.join(__dirname, 'public')));

// Store sessions keyed by client IP
const sessions = new Map();
const MAX_DIGITS_PER_IP = 5_000_000; // Safety cap (~5 MB string) to protect 512MB RAM

function getClientIp(req) {
  const forwarded = req.headers['x-forwarded-for'];
  if (forwarded) {
    return forwarded.split(',')[0].trim();
  }
  return req.ip || req.socket.remoteAddress || 'unknown-device';
}

function getOrCreateSession(ip) {
  if (!sessions.has(ip)) {
    sessions.set(ip, {
      ip,
      digits: '',
      status: 'idle', // 'idle' | 'running' | 'stopped'
      startedAt: null,
      elapsedMs: 0,
      worker: null
    });
  }
  return sessions.get(ip);
}

// Health check endpoint (for external UptimeRobot / cron pings)
app.get('/ping', (req, res) => {
  res.status(200).json({ ok: true, activeSessions: sessions.size });
});

// Get current device status & progress
app.get('/api/status', (req, res) => {
  const ip = getClientIp(req);
  const session = getOrCreateSession(ip);

  const liveElapsed =
    session.status === 'running' && session.startedAt
      ? session.elapsedMs + (Date.now() - session.startedAt)
      : session.elapsedMs;

  res.json({
    ip,
    status: session.status,
    count: session.digits.length,
    elapsedSeconds: Math.floor(liveElapsed / 1000),
    previewStart: session.digits.slice(0, 60),
    previewEnd: session.digits.slice(-60)
  });
});

// Start or resume calculating
app.post('/api/start', (req, res) => {
  const ip = getClientIp(req);
  const session = getOrCreateSession(ip);

  if (session.status === 'running') {
    return res.json({ message: 'Already calculating', count: session.digits.length });
  }

  if (!session.worker) {
    const worker = new Worker(path.join(__dirname, 'pi-worker.js'));
    worker.on('message', (msg) => {
      if (msg.type === 'digits') {
        if (session.digits.length < MAX_DIGITS_PER_IP) {
          session.digits += msg.data;
        } else {
          worker.postMessage({ command: 'stop' });
        }
      } else if (msg.type === 'stopped') {
        if (session.startedAt) {
          session.elapsedMs += Date.now() - session.startedAt;
          session.startedAt = null;
        }
        session.status = 'stopped';
      }
    });
    worker.on('error', (err) => {
      console.error(`Worker error for ${ip}:`, err);
      session.status = 'stopped';
    });
    session.worker = worker;
  }

  session.status = 'running';
  session.startedAt = Date.now();
  session.worker.postMessage({ command: 'start' });

  res.json({ status: 'running', count: session.digits.length });
});

// Stop calculating and unlock search/visualizer
app.post('/api/stop', (req, res) => {
  const ip = getClientIp(req);
  const session = getOrCreateSession(ip);

  if (session.worker && session.status === 'running') {
    session.worker.postMessage({ command: 'stop' });
    session.elapsedMs += Date.now() - session.startedAt;
    session.startedAt = null;
    session.status = 'stopped';
  }

  res.json({ status: 'stopped', count: session.digits.length });
});

// Reset session
app.post('/api/reset', (req, res) => {
  const ip = getClientIp(req);
  const session = sessions.get(ip);
  if (session && session.worker) {
    session.worker.terminate();
  }
  sessions.delete(ip);
  res.json({ status: 'idle', count: 0 });
});

// Search patterns in calculated digits
app.get('/api/search', (req, res) => {
  const ip = getClientIp(req);
  const session = getOrCreateSession(ip);
  const query = (req.query.q || '').replace(/[^0-9]/g, '');

  if (!query) {
    return res.status(400).json({ error: 'Enter numeric digits to search.' });
  }

  const positions = [];
  let idx = session.digits.indexOf(query);
  while (idx !== -1 && positions.length < 100) {
    positions.push(idx + 1); // 1-based decimal position
    idx = session.digits.indexOf(query, idx + 1);
  }

  // Count total occurrences beyond first 100
  let totalMatches = positions.length;
  if (idx !== -1) {
    while (idx !== -1) {
      totalMatches++;
      idx = session.digits.indexOf(query, idx + 1);
    }
  }

  const firstPos = positions.length > 0 ? positions[0] - 1 : -1;
  const contextSnippet =
    firstPos !== -1
      ? {
          before: session.digits.slice(Math.max(0, firstPos - 12), firstPos),
          match: query,
          after: session.digits.slice(firstPos + query.length, firstPos + query.length + 12)
        }
      : null;

  res.json({
    query,
    totalMatches,
    positions,
    firstStartIndex: firstPos >= 0 ? firstPos : 0,
    contextSnippet
  });
});

// Fetch a 36-digit slice for the 6x6 Canvas
app.get('/api/slice', (req, res) => {
  const ip = getClientIp(req);
  const session = getOrCreateSession(ip);
  const offset = Math.max(0, parseInt(req.query.offset || '0', 10));
  const slice = session.digits.slice(offset, offset + 36);

  // Digit frequency stats across entire calculated dataset
  const freq = Array(10).fill(0);
  for (let i = 0; i < session.digits.length; i++) {
    freq[session.digits.charCodeAt(i) - 48]++;
  }

  res.json({
    offset,
    totalDigits: session.digits.length,
    slice,
    freq
  });
});

const PORT = process.env.PORT || 3000;
app.listen(PORT, '0.0.0.0', () => {
  console.log(`Pi Explorer running on port ${PORT}`);
});
