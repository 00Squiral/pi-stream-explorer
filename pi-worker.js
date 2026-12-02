const { parentPort } = require('worker_threads');
const { computePiChudnovskySinglePass } = require('./chudnovsky-engine');

parentPort.on('message', (msg) => {
  if (msg.command === 'compute-target') {
    const targetDigits = Math.max(10, Math.min(30_000_000, parseInt(msg.targetDigits || '100000', 10)));
    try {
      const digitsStr = computePiChudnovskySinglePass(targetDigits, (estDigits, phase) => {
        parentPort.postMessage({
          type: 'progress',
          estDigits,
          targetDigits,
          phase
        });
      });
      parentPort.postMessage({
        type: 'done',
        digits: digitsStr,
        targetDigits
      });
    } catch (err) {
      parentPort.postMessage({
        type: 'error',
        error: err.message || 'Worker computation error'
      });
    }
  }
});
