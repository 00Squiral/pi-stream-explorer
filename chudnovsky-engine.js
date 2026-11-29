// Single-Pass Chudnovsky Binary Splitting Pi Calculator (BigInt)
// Computes exact N decimal digits after "3." in one binary-splitting pass with live progress callbacks.

const C = 640320n;
const C3_OVER_24 = (C * C * C) / 24n;

function binarySplit(a, b, onStep) {
  if (b - a === 1n) {
    let Pab, Qab;
    if (a === 0n) {
      Pab = 1n;
      Qab = 1n;
    } else {
      Pab = (6n * a - 5n) * (2n * a - 1n) * (6n * a - 1n);
      Qab = a * a * a * C3_OVER_24;
    }
    let Tab = Pab * (13591409n + 545140134n * a);
    if (a % 2n === 1n) {
      Tab = -Tab;
    }
    if (onStep) onStep(1n);
    return { P: Pab, Q: Qab, T: Tab };
  }

  const m = (a + b) / 2n;
  const left = binarySplit(a, m, onStep);
  const right = binarySplit(m, b, onStep);

  const P = left.P * right.P;
  const Q = left.Q * right.Q;
  const T = right.Q * left.T + left.P * right.T;
  return { P, Q, T };
}

function bigIntSqrt(n) {
  if (n < 0n) throw new Error('Negative sqrt');
  if (n < 2n) return n;
  const bitLen = n.toString(2).length;
  let x = 1n << BigInt((bitLen + 1) >> 1);
  while (true) {
    const y = (x + n / x) >> 1n;
    if (y >= x) return x;
    x = y;
  }
}

// Single-pass Chudnovsky computation for `digits` decimal places.
// `onProgress` receives (estimatedDigitsDone, phaseLabel)
function computePiChudnovskySinglePass(digits, onProgress) {
  if (digits <= 0) return '';
  const guardDigits = 16;
  const totalPrecision = digits + guardDigits;
  const totalTerms = BigInt(Math.ceil(totalPrecision / 14.181647462725477) + 2);
  const totalTermsNum = Number(totalTerms);

  let completedTerms = 0;
  let lastReportMs = Date.now();

  if (onProgress) onProgress(0, 'Binary-Splitting Tree');

  const { Q, T } = binarySplit(0n, totalTerms, (inc) => {
    completedTerms += Number(inc);
    if (onProgress && (completedTerms & 127) === 0) {
      const now = Date.now();
      if (now - lastReportMs >= 120) {
        lastReportMs = now;
        // Binary splitting accounts for ~70% of total runtime; final sqrt & division ~30%
        const estDigits = Math.min(digits - 1, Math.floor((completedTerms / totalTermsNum) * digits * 0.72));
        onProgress(estDigits, 'Binary-Splitting Tree');
      }
    }
  });

  if (onProgress) onProgress(Math.floor(digits * 0.75), 'BigInt √10005');
  const scale = 10n ** BigInt(totalPrecision);
  const sqrtC = bigIntSqrt(10005n * scale * scale);

  if (onProgress) onProgress(Math.floor(digits * 0.9), 'Final Division');
  const piScaled = (Q * 426880n * sqrtC) / T;

  const str = piScaled.toString();
  const result = str.slice(1, 1 + digits);
  if (onProgress) onProgress(result.length, 'Complete');
  return result;
}

module.exports = { computePiChudnovskySinglePass };
