const express = require('express');
const path = require('path');
const { Worker } = require('worker_threads');

const app = express();
app.set('trust proxy', true);
app.use(express.json({ limit: '15mb' }));
app.use(express.static(path.join(__dirname, 'public')));

const sessions = new Map();
const MAX_DIGITS_PER_IP = 30_000_000;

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
      targetDigits: 100000,
      estDigits: 0,
      phase: 'Idle',
      status: 'idle', // 'idle' | 'running' | 'completed' | 'stopped'
      computeMode: 'server',
      startedAt: null,
      elapsedMs: 0,
      worker: null,
      speedHistory: [],
      lastHistorySampleMs: 0,
      lastHistoryCount: 0
    });
  }
  return sessions.get(ip);
}

function recordSpeedSample(session, nowMs, effectiveCount) {
  if (session.status !== 'running' || !session.startedAt) return;

  if (nowMs - session.lastHistorySampleMs >= 500) {
    const activeElapsedMs = session.elapsedMs + (nowMs - session.startedAt);
    const dt = (nowMs - session.lastHistorySampleMs) / 1000;
    const dCount = effectiveCount - session.lastHistoryCount;
    const pointDps = dt > 0 ? Math.max(0, Math.round(dCount / dt)) : 0;

    session.speedHistory.push({
      t: Number((activeElapsedMs / 1000).toFixed(1)),
      dps: pointDps
    });

    if (session.speedHistory.length > 400) {
      const compressed = [];
      for (let i = 0; i < session.speedHistory.length; i += 2) {
        compressed.push(session.speedHistory[i]);
      }
      session.speedHistory = compressed;
    }

    session.lastHistorySampleMs = nowMs;
    session.lastHistoryCount = effectiveCount;
  }
}

function terminateServerWorker(session) {
  if (session.worker) {
    session.worker.terminate();
    session.worker = null;
  }
}

function startServerSinglePass(session, nowMs) {
  terminateServerWorker(session);
  const worker = new Worker(path.join(__dirname, 'pi-worker.js'));
  session.worker = worker;

  worker.on('message', (msg) => {
    if (session.status !== 'running' || session.computeMode !== 'server') return;
    const now = Date.now();

    if (msg.type === 'progress') {
      session.estDigits = Math.max(session.estDigits, msg.estDigits || 0);
      session.phase = msg.phase || 'Computing';
      recordSpeedSample(session, now, session.estDigits);
    } else if (msg.type === 'done') {
      session.digits = msg.digits;
      session.estDigits = msg.digits.length;
      session.phase = 'Complete';
      if (session.startedAt) {
        session.elapsedMs += Math.max(0, now - session.startedAt);
        session.startedAt = null;
      }
      const totalSec = Math.max(0.05, session.elapsedMs / 1000);
      const avgDps = Math.round(session.digits.length / totalSec);
      session.speedHistory.push({ t: Number(totalSec.toFixed(1)), dps: avgDps });
      session.status = 'completed';
      terminateServerWorker(session);
    } else if (msg.type === 'error') {
      session.phase = 'Error';
      session.status = 'stopped';
      terminateServerWorker(session);
    }
  });

  worker.on('error', (err) => {
    console.error(`Worker error for ${session.ip}:`, err);
    terminateServerWorker(session);
  });

  worker.postMessage({
    command: 'compute-target',
    targetDigits: session.targetDigits
  });
}

function letterToDigitChar(ch) {
  if (ch >= 'A' && ch <= 'I') return String(ch.charCodeAt(0) - 64);
  if (ch === '0') return '0';
  return null;
}

app.get('/ping', (req, res) => {
  res.status(200).json({ ok: true, activeSessions: sessions.size });
});

app.get('/api/status', (req, res) => {
  const ip = getClientIp(req);
  const session = getOrCreateSession(ip);
  const now = Date.now();

  const liveElapsedMs =
    session.status === 'running' && session.startedAt
      ? session.elapsedMs + Math.max(0, now - session.startedAt)
      : session.elapsedMs;

  const effectiveCount =
    session.status === 'running'
      ? Math.max(session.digits.length, session.estDigits)
      : session.digits.length;

  const liveSec = liveElapsedMs / 1000;
  const dps = liveSec > 0.05 ? Math.round(effectiveCount / liveSec) : 0;

  res.json({
    ip,
    status: session.status,
    computeMode: session.computeMode,
    targetDigits: session.targetDigits,
    count: session.digits.length,
    effectiveCount,
    phase: session.phase,
    elapsedMs: liveElapsedMs,
    elapsedSeconds: Math.floor(liveSec),
    digitsPerSec: dps,
    speedHistory: session.speedHistory
  });
});

app.post('/api/start', (req, res) => {
  const ip = getClientIp(req);
  const session = getOrCreateSession(ip);
  const now = Date.now();
  const preferredMode = req.body && req.body.mode === 'client' ? 'client' : 'server';
  const reqTarget = parseInt((req.body && req.body.targetDigits) || '100000', 10);
  const targetDigits = Math.max(10, Math.min(MAX_DIGITS_PER_IP, isNaN(reqTarget) ? 100000 : reqTarget));

  session.digits = '';
  session.estDigits = 0;
  session.targetDigits = targetDigits;
  session.phase = 'Binary-Splitting Tree';
  session.status = 'running';
  session.computeMode = preferredMode;
  session.startedAt = now;
  session.elapsedMs = 0;
  session.lastHistorySampleMs = now;
  session.lastHistoryCount = 0;
  session.speedHistory = [];

  if (preferredMode === 'server') {
    startServerSinglePass(session, now);
  } else {
    terminateServerWorker(session);
  }

  res.json({
    status: session.status,
    computeMode: session.computeMode,
    targetDigits: session.targetDigits
  });
});

// Switch between Local (client) and Server when user enters or leaves page
app.post('/api/mode', (req, res) => {
  const ip = getClientIp(req);
  const session = getOrCreateSession(ip);
  const now = Date.now();
  const nextMode = req.body && req.body.mode === 'client' ? 'client' : 'server';

  if (session.status !== 'running') {
    session.computeMode = nextMode;
    return res.json({ status: session.status, computeMode: session.computeMode });
  }

  if (session.computeMode === nextMode) {
    return res.json({ status: session.status, computeMode: session.computeMode });
  }

  if (session.startedAt) {
    session.elapsedMs += Math.max(0, now - session.startedAt);
    session.startedAt = now;
  }

  session.computeMode = nextMode;
  if (nextMode === 'client') {
    // Pause server worker and let browser run single-pass Chudnovsky for targetDigits
    terminateServerWorker(session);
    session.estDigits = 0;
    session.phase = 'Local Single-Pass';
  } else {
    // User left page -> hand single-pass target computation to server
    session.estDigits = 0;
    session.phase = 'Server Single-Pass';
    startServerWorker(session, now);
  }

  res.json({ status: session.status, computeMode: session.computeMode });
});

// Client posts completed single-pass digits to server
app.post('/api/complete-client', (req, res) => {
  const ip = getClientIp(req);
  const session = getOrCreateSession(ip);
  const now = Date.now();

  const { digits, elapsedMs, speedHistory } = req.body || {};
  if (typeof digits === 'string' && digits.length > 0) {
    session.digits = digits.slice(0, MAX_DIGITS_PER_IP);
    session.estDigits = session.digits.length;
    session.phase = 'Complete';
    session.status = 'completed';
    session.startedAt = null;
    if (typeof elapsedMs === 'number' && elapsedMs >= 0) {
      session.elapsedMs = elapsedMs;
    } else if (session.startedAt) {
      session.elapsedMs += Math.max(0, now - session.startedAt);
    }
    if (Array.isArray(speedHistory) && speedHistory.length > 0) {
      session.speedHistory = speedHistory;
    }
  }

  res.json({ ok: true, count: session.digits.length, status: session.status });
});

app.post('/api/stop', (req, res) => {
  const ip = getClientIp(req);
  const session = getOrCreateSession(ip);
  const now = Date.now();

  terminateServerWorker(session);
  if (session.startedAt) {
    session.elapsedMs += Math.max(0, now - session.startedAt);
    session.startedAt = null;
  }
  if (session.status === 'running') {
    session.status = 'stopped';
    session.phase = 'Cancelled';
  }

  res.json({ status: session.status, count: session.digits.length });
});

app.post('/api/reset', (req, res) => {
  const ip = getClientIp(req);
  const session = sessions.get(ip);
  if (session) {
    terminateServerWorker(session);
  }
  sessions.delete(ip);
  res.json({ status: 'idle', count: 0 });
});

app.get('/api/chunk', (req, res) => {
  const ip = getClientIp(req);
  const session = getOrCreateSession(ip);
  const start = Math.max(0, parseInt(req.query.start || '0', 10));
  const length = Math.min(250_000, Math.max(1, parseInt(req.query.length || '50000', 10)));

  res.json({
    start,
    total: session.digits.length,
    data: session.digits.slice(start, start + length)
  });
});

app.get('/api/analytics', (req, res) => {
  const ip = getClientIp(req);
  const session = getOrCreateSession(ip);
  const digits = session.digits;
  const total = digits.length;

  const counts = Array(10).fill(0);
  const bigrams = Array.from({ length: 10 }, () => Array(10).fill(0));

  for (let i = 0; i < total; i++) {
    const d = digits.charCodeAt(i) - 48;
    if (d >= 0 && d <= 9) {
      counts[d]++;
      if (i + 1 < total) {
        const nextD = digits.charCodeAt(i + 1) - 48;
        if (nextD >= 0 && nextD <= 9) {
          bigrams[d][nextD]++;
        }
      }
    }
  }

  res.json({
    total,
    counts,
    bigrams
  });
});

app.get('/api/export', (req, res) => {
  const ip = getClientIp(req);
  const session = getOrCreateSession(ip);
  res.setHeader('Content-Type', 'text/plain; charset=utf-8');
  res.setHeader('Content-Disposition', `attachment; filename="pi-${session.digits.length}-digits.txt"`);
  res.send(`3.${session.digits}`);
});

app.get('/api/search-digits', (req, res) => {
  const ip = getClientIp(req);
  const session = getOrCreateSession(ip);
  const query = (req.query.q || '').replace(/[^0-9]/g, '');

  if (!query) {
    return res.status(400).json({ error: 'Enter digits to search.' });
  }

  const matches = [];
  let idx = session.digits.indexOf(query);
  while (idx !== -1 && matches.length < 300) {
    matches.push(idx);
    idx = session.digits.indexOf(query, idx + 1);
  }

  let totalMatches = matches.length;
  while (idx !== -1) {
    totalMatches++;
    idx = session.digits.indexOf(query, idx + 1);
  }

  res.json({
    query,
    totalMatches,
    matches
  });
});

app.get('/api/search-letters', (req, res) => {
  const ip = getClientIp(req);
  const session = getOrCreateSession(ip);
  const rawQuery = (req.query.q || '').toUpperCase().replace(/[^A-I0]/g, '');

  if (!rawQuery) {
    return res.status(400).json({ error: 'Enter letters A–I (or 0) to search.' });
  }

  let digitPattern = '';
  for (let i = 0; i < rawQuery.length; i++) {
    const mapped = letterToDigitChar(rawQuery[i]);
    if (mapped) digitPattern += mapped;
  }

  const matches = [];
  let idx = session.digits.indexOf(digitPattern);
  while (idx !== -1 && matches.length < 300) {
    matches.push(idx);
    idx = session.digits.indexOf(digitPattern, idx + 1);
  }

  let totalMatches = matches.length;
  while (idx !== -1) {
    totalMatches++;
    idx = session.digits.indexOf(digitPattern, idx + 1);
  }

  res.json({
    query: rawQuery,
    digitPattern,
    totalMatches,
    matches
  });
});

app.post('/api/search-pattern', (req, res) => {
  const ip = getClientIp(req);
  const session = getOrCreateSession(ip);
  const { grid, mode, cols } = req.body;

  if (!Array.isArray(grid) || grid.length !== 36) {
    return res.status(400).json({ error: 'Invalid 6x6 grid payload.' });
  }

  const gridCols = Math.max(6, Math.min(256, parseInt(cols || '64', 10)));
  const digits = session.digits;
  const totalDigits = digits.length;
  const totalRows = Math.floor(totalDigits / gridCols);

  if (totalRows < 6) {
    return res.json({
      totalMatches: 0,
      matches: [],
      message: 'Not enough digits calculated to form 6 rows yet.'
    });
  }

  const activeCells = [];
  for (let r = 0; r < 6; r++) {
    for (let c = 0; c < 6; c++) {
      const val = grid[r * 6 + c];
      if (val !== null && val !== undefined) {
        activeCells.push({ r, c, val });
      }
    }
  }

  if (activeCells.length === 0) {
    return res.status(400).json({ error: 'Draw at least one cell on the 6x6 grid first.' });
  }

  const matches = [];
  const maxRow = totalRows - 6;
  const maxCol = gridCols - 6;

  for (let row = 0; row <= maxRow; row++) {
    for (let col = 0; col <= maxCol; col++) {
      let matched = true;
      for (let i = 0; i < activeCells.length; i++) {
        const cell = activeCells[i];
        const idx = (row + cell.r) * gridCols + (col + cell.c);
        const d = digits.charCodeAt(idx) - 48;

        if (mode === 'bw') {
          const parity = d % 2;
          if (parity !== cell.val) {
            matched = false;
            break;
          }
        } else {
          if (d !== cell.val) {
            matched = false;
            break;
          }
        }
      }

      if (matched) {
        matches.push({
          row,
          col,
          startIndex: row * gridCols + col
        });
        if (matches.length >= 150) break;
      }
    }
    if (matches.length >= 150) break;
  }

  res.json({
    totalMatches: matches.length,
    capped: matches.length >= 150,
    cols: gridCols,
    matches
  });
});

const PORT = process.env.PORT || 3000;
app.listen(PORT, '0.0.0.0', () => {
  console.log(`Pi Single-Pass Chudnovsky Explorer running on port ${PORT}`);
});
