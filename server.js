const express = require('express');
const path = require('path');
const { Worker } = require('worker_threads');

const app = express();
app.set('trust proxy', true);
app.use(express.json());
app.use(express.static(path.join(__dirname, 'public')));

const sessions = new Map();
const MAX_DIGITS_PER_IP = 5_000_000;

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
      status: 'idle',
      startedAt: null,
      elapsedMs: 0,
      worker: null
    });
  }
  return sessions.get(ip);
}

app.get('/ping', (req, res) => {
  res.status(200).json({ ok: true, activeSessions: sessions.size });
});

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
    previewStart: session.digits.slice(0, 50),
    previewEnd: session.digits.slice(-50)
  });
});

app.post('/api/start', (req, res) => {
  const ip = getClientIp(req);
  const session = getOrCreateSession(ip);

  if (session.status === 'running') {
    return res.json({ status: 'running', count: session.digits.length });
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

app.post('/api/reset', (req, res) => {
  const ip = getClientIp(req);
  const session = sessions.get(ip);
  if (session && session.worker) {
    session.worker.terminate();
  }
  sessions.delete(ip);
  res.json({ status: 'idle', count: 0 });
});

// Stream any slice of digits for the virtualized scrollable Digits & Pixel views
app.get('/api/chunk', (req, res) => {
  const ip = getClientIp(req);
  const session = getOrCreateSession(ip);
  const start = Math.max(0, parseInt(req.query.start || '0', 10));
  const length = Math.min(100_000, Math.max(1, parseInt(req.query.length || '5000', 10)));

  res.json({
    start,
    total: session.digits.length,
    data: session.digits.slice(start, start + length)
  });
});

// Exact substring search for Digits mode (e.g., "123")
app.get('/api/search-digits', (req, res) => {
  const ip = getClientIp(req);
  const session = getOrCreateSession(ip);
  const query = (req.query.q || '').replace(/[^0-9]/g, '');

  if (!query) {
    return res.status(400).json({ error: 'Enter digits to search.' });
  }

  const matches = [];
  let idx = session.digits.indexOf(query);
  while (idx !== -1 && matches.length < 200) {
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

// 2D 6x6 Visual Pattern Search across the Pixel Grid
app.post('/api/search-pattern', (req, res) => {
  const ip = getClientIp(req);
  const session = getOrCreateSession(ip);
  const { grid, mode, cols } = req.body;
  // grid: array of 36 values: null (wildcard/blank), 0-9 (color mode), or 0/1 (bw mode: 0=even/black, 1=odd/white)

  if (!Array.isArray(grid) || grid.length !== 36) {
    return res.status(400).json({ error: 'Invalid 6x6 grid payload.' });
  }

  const gridCols = Math.max(6, Math.min(256, parseInt(cols || '64', 10)));
  const digits = session.digits;
  const totalDigits = digits.length;
  const totalRows = Math.floor(totalDigits / gridCols);

  if (totalRows < 6) {
    return res.json({ totalMatches: 0, matches: [], message: 'Not enough digits calculated to form 6 rows yet.' });
  }

  // Extract active (non-null) cells to speed up matching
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
          const parity = d % 2; // 0 = even (black), 1 = odd (white)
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
        if (matches.length >= 100) break;
      }
    }
    if (matches.length >= 100) break;
  }

  res.json({
    totalMatches: matches.length,
    capped: matches.length >= 100,
    cols: gridCols,
    matches
  });
});

const PORT = process.env.PORT || 3000;
app.listen(PORT, '0.0.0.0', () => {
  console.log(`Pi Pixel Pattern Explorer running on port ${PORT}`);
});
