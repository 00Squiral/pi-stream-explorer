const { parentPort } = require('worker_threads');

// Gibbons' Unbounded Spigot Algorithm for Pi using BigInt
let q = 1n;
let r = 0n;
let t = 1n;
let k = 1n;
let n = 3n;
let l = 3n;

let running = false;
let batch = '';
let isFirstDigit = true;

function computeLoop() {
  if (!running) return;

  const startTime = Date.now();
  // Run in ~120ms time slices so control messages ('stop') are processed immediately
  while (running && Date.now() - startTime < 120) {
    if (4n * q + r - t < n * t) {
      const digit = n.toString();
      if (isFirstDigit) {
        isFirstDigit = false; // Skip leading '3' so index 0 is the 1st decimal place ('1')
      } else {
        batch += digit;
      }

      const nr = 10n * (r - n * t);
      n = (10n * (3n * q + r)) / t - 10n * n;
      q *= 10n;
      r = nr;
    } else {
      const nr = (2n * q + r) * l;
      const nn = (q * (7n * k + 2n) + r * l) / (t * l);
      q *= k;
      t *= l;
      l += 2n;
      k += 1n;
      n = nn;
      r = nr;
    }
  }

  if (batch.length > 0) {
    parentPort.postMessage({ type: 'digits', data: batch });
    batch = '';
  }

  if (running) {
    setImmediate(computeLoop);
  }
}

parentPort.on('message', (msg) => {
  if (msg.command === 'start') {
    if (!running) {
      running = true;
      computeLoop();
    }
  } else if (msg.command === 'stop') {
    running = false;
    if (batch.length > 0) {
      parentPort.postMessage({ type: 'digits', data: batch });
      batch = '';
    }
    parentPort.postMessage({ type: 'stopped' });
  }
});
