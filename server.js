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
      worker: null,
      recentSamples: [],
      speedHistory: [], // [{ t: elapsedSec, dps: digitsPerSec }]
      lastHistorySampleMs: 0,
      lastHistoryCount: 0
    });
  }
  return sessions.get(ip);
}

function recordSample(session, nowMs) {
  session.recentSamples.push({ timeMs: nowMs, count: session.digits.length });
  while (session.recentSamples.length > 0 && nowMs - session.recentSamples[0].timeMs > 5000) {
    session.recentSamples.shift();
  }

  if (session.status === 'running' && session.startedAt) {
    const activeElapsedMs = session.elapsedMs + (nowMs - session.startedAt);
    if (nowMs - session.lastHistorySampleMs >= 1000) {
      const dt = (nowMs - session.lastHistorySampleMs) / 1000;
      const dCount = session.digits.length - session.lastHistoryCount;
      const pointDps = dt > 0 ? Math.max(0, Math.round(dCount / dt)) : 0;

      session.speedHistory.push({
        t: Math.round(activeElapsedMs / 1000),
        dps: pointDps
      });

      // Downsample if history gets huge over multi-hour runs
      if (session.speedHistory.length > 400) {
        const compressed = [];
        for (let i = 0; i < session.speedHistory.length; i += 2) {
          compressed.push(session.speedHistory[i]);
        }
        session.speedHistory = compressed;
      }

      session.lastHistorySampleMs = nowMs;
      session.lastHistoryCount = session.digits.length;
    }
  }
}

function computeDigitsPerSec(session, nowMs) {
  if (session.status !== 'running') return 0;
  recordSample(session, nowMs);
  if (session.recentSamples.length < 2) return 0;

  const oldest = session.recentSamples[0];
  const latest = session.recentSamples[session.recentSamples.length - 1];
  const dtSec = (latest.timeMs - oldest.timeMs) / 1000;
  if (dtSec <= 0.1) return 0;

  return Math.max(0, Math.round((latest.count - oldest.count) / dtSec));
}

// Greedy Left-to-Right Letter Tokenizer matching user rule:
// 1->A ... 9->I, 10->J ... 26->Z, 0->0
// Example: "99" -> "II", "26" -> "Z", "27" -> "BG"
function tokenizeLetters(digitsStr) {
  const tokens = [];
  let i = 0;
  const len = digitsStr.length;
  while (i < len) {
    const d1 = digitsStr.charCodeAt(i) - 48;
    if (d1 === 0) {
      tokens.push({ ch: '0', start: i, len: 1 });
      i += 1;
    } else if (i + 1 < len) {
      const d2 = digitsStr.charCodeAt(i + 1) - 48;
      const twoDigit = d1 * 10 + d2;
      if (twoDigit >= 10 && twoDigit <= 26) {
        tokens.push({
          ch: String.fromCharCode(64 + twoDigit),
          start: i,
          len: 2
        });
        i += 2;
      } else {
        tokens.push({
          ch: String.fromCharCode(64 + d1),
          start: i,
          len: 1
        });
        i += 1;
      }
    } else {
      tokens.push({
        ch: String.fromCharCode(64 + d1),
        start: i,
        len: 1
      });
      i += 1;
    }
  }
  return tokens;
}

app.get('/ping', (req, res) => {
  res.status(200).json({ ok: true, activeSessions: sessions.size });
});

app.get('/api/status', (req, res) => {
  const ip = getClientIp(req);
  const session = getOrCreateSession(ip);
  const now = Date.now();

  const liveElapsed =
    session.status === 'running' && session.startedAt
      ? session.elapsedMs + (now - session.startedAt)
      : session.elapsedMs;

  const dps = computeDigitsPerSec(session, now);

  res.json({
    ip,
    status: session.status,
    count: session.digits.length,
    elapsedSeconds: Math.floor(liveElapsed / 1000),
    digitsPerSec: dps,
    speedHistory: session.speedHistory
  });
});

app.post('/api/start', (req, res) => {
  const ip = getClientIp(req);
  const session = getOrCreateSession(ip);
  const now = Date.now();

  if (session.status === 'running') {
    return res.json({ status: 'running', count: session.digits.length });
  }

  if (!session.worker) {
    const worker = new Worker(path.join(__dirname, 'pi-worker.js'));
    worker.on('message', (msg) => {
      if (msg.type === 'digits') {
        if (session.digits.length < MAX_DIGITS_PER_IP) {
          session.digits += msg.data;
          recordSample(session, Date.now());
        } else {
          worker.postMessage({ command: 'stop' });
        }
      } else if (msg.type === 'stopped') {
        if (session.startedAt) {
          session.elapsedMs += Date.now() - session.startedAt;
          session.startedAt = null;
        }
        session.status = 'stopped';
        session.recentSamples = [];
      }
    });
    worker.on('error', (err) => {
      console.error(`Worker error for ${ip}:`, err);
      session.status = 'stopped';
      session.recentSamples = [];
    });
    session.worker = worker;
  }

  session.status = 'running';
  session.startedAt = now;
  session.lastHistorySampleMs = now;
  session.lastHistoryCount = session.digits.length;
  session.recentSamples = [{ timeMs: now, count: session.digits.length }];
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
    session.recentSamples = [];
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

app.get('/api/chunk', (req, res) => {
  const ip = getClientIp(req);
  const session = getOrCreateSession(ip);
  const start = Math.max(0, parseInt(req.query.start || '0', 10));
  const length = Math.min(100_000, Math.max(1, parseInt(req.query.length || '50000', 10)));

  res.json({
    start,
    total: session.digits.length,
    data: session.digits.slice(start, start + length)
  });
});

// Exact substring search for Digits mode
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

// Greedy A=1..Z=26 Letter Search (e.g., "Z", "BG", "II", "HELLO")
app.get('/api/search-letters', (req, res) => {
  const ip = getClientIp(req);
  const session = getOrCreateSession(ip);
  const query = (req.query.q || '').toUpperCase().replace(/[^A-Z0]/g, '');

  if (!query) {
    return res.status(400).json({ error: 'Enter letters A-Z (or 0) to search.' });
  }

  const tokens = tokenizeLetters(session.digits);
  const letterStream = tokens.map(t => t.ch).join('');

  const matches = [];
  let tokenIdx = letterStream.indexOf(query);
  while (tokenIdx !== -1 && matches.length < 300) {
    const firstTok = tokens[tokenIdx];
    const lastTok = tokens[tokenIdx + query.length - 1];
    matches.push({
      tokenIndex: tokenIdx,
      digitStart: firstTok.start,
      digitLength: (lastTok.start + lastTok.len) - firstTok.start,
      rawDigits: session.digits.slice(firstTok.start, lastTok.start + lastTok.len)
    });
    tokenIdx = letterStream.indexOf(query, tokenIdx + 1);
  }

  let totalMatches = matches.length;
  while (tokenIdx !== -1) {
    totalMatches++;
    tokenIdx = letterStream.indexOf(query, tokenIdx + 1);
  }

  res.json({
    query,
    totalMatches,
    totalTokens: tokens.length,
    matches
  });
});

// 2D 6x6 Visual Pattern Search across the Pixel Grid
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
  console.log(`Pi Pixel Pattern Explorer running on port ${PORT}`);
});
