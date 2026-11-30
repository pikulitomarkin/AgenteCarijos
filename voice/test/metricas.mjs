/**
 * Métricas de áudio usadas pelo teste loopback: estatística, espectro (Welch/FFT), estalos e WAV.
 */
export const quantis = (arr, ps = [0.5, 0.95, 0.99, 1]) => {
  if (!arr.length) return ps.map(() => null);
  const s = [...arr].sort((a, b) => a - b);
  return ps.map(p => +s[Math.min(s.length - 1, Math.floor(p * (s.length - 1)))].toFixed(2));
};
export const media = (a) => (a.length ? +(a.reduce((x, y) => x + y, 0) / a.length).toFixed(2) : null);
export const rms = (a, i0 = 0, i1 = a.length) => { let s = 0; for (let i = i0; i < i1; i++) s += a[i] * a[i]; return Math.sqrt(s / Math.max(1, i1 - i0)); };

function fft(re, im) {
  const n = re.length;
  for (let i = 1, j = 0; i < n; i++) {
    let bit = n >> 1; for (; j & bit; bit >>= 1) j ^= bit; j ^= bit;
    if (i < j) { [re[i], re[j]] = [re[j], re[i]]; [im[i], im[j]] = [im[j], im[i]]; }
  }
  for (let len = 2; len <= n; len <<= 1) {
    const a = -2 * Math.PI / len, wr = Math.cos(a), wi = Math.sin(a);
    for (let i = 0; i < n; i += len) {
      let cr = 1, ci = 0;
      for (let k = 0; k < len / 2; k++) {
        const ur = re[i + k], ui = im[i + k], vr = re[i + k + len / 2] * cr - im[i + k + len / 2] * ci, vi = re[i + k + len / 2] * ci + im[i + k + len / 2] * cr;
        re[i + k] = ur + vr; im[i + k] = ui + vi; re[i + k + len / 2] = ur - vr; im[i + k + len / 2] = ui - vi;
        const t = cr * wr - ci * wi; ci = cr * wi + ci * wr; cr = t;
      }
    }
  }
}

/** Espectro médio (Welch, janela Hann de 1024) só dos trechos com voz. Devolve energia por faixa em dB relativa a 0–4 kHz. */
export function faixas(pcm, fs) {
  const N = 1024, hann = Float64Array.from({ length: N }, (_, i) => 0.5 - 0.5 * Math.cos(2 * Math.PI * i / N));
  const psd = new Float64Array(N / 2); let frames = 0;
  for (let i = 0; i + N <= pcm.length; i += N / 2) {
    if (rms(pcm, i, i + N) < 300) continue;
    const re = new Float64Array(N), im = new Float64Array(N);
    for (let k = 0; k < N; k++) re[k] = pcm[i + k] * hann[k];
    fft(re, im);
    for (let k = 0; k < N / 2; k++) psd[k] += re[k] ** 2 + im[k] ** 2;
    frames++;
  }
  const banda = (f0, f1) => { let s = 0; for (let k = Math.ceil(f0 * N / fs); k < Math.min(N / 2, f1 * N / fs); k++) s += psd[k]; return s; };
  const ref = banda(0, 4000) || 1, db = (x) => +(10 * Math.log10(x / ref + 1e-12)).toFixed(1);
  const r = { quadros: frames, '4-8k': db(banda(4000, 8000)), '8-12k': db(banda(8000, 12000)) };
  if (fs > 24000) r['12-24k'] = db(banda(12000, 24000));
  return r;
}

/** Estalos por segundo de voz: salto entre amostras vizinhas > 8x o salto típico do trecho (10 ms). */
export function estalos(pcm, fs) {
  const W = Math.round(fs / 100); let n = 0, voz = 0;
  for (let i = W; i + W <= pcm.length; i += W) {
    let s = 0; for (let k = i; k < i + W; k++) s += Math.abs(pcm[k] - pcm[k - 1]);
    const tip = s / W; if (rms(pcm, i, i + W) < 150 && tip < 30) continue;
    voz++;
    for (let k = i; k < i + W; k++) if (Math.abs(pcm[k] - pcm[k - 1]) > 8 * tip + 2000) n++;
  }
  return { porSegundo: voz ? +(n / (voz / 100)).toFixed(2) : 0, segundosDeVoz: +(voz / 100).toFixed(1) };
}

export function wav(samples, fs, ch = 1) {
  const data = Buffer.from(samples.buffer, samples.byteOffset, samples.byteLength), h = Buffer.alloc(44);
  h.write('RIFF', 0); h.writeUInt32LE(36 + data.length, 4); h.write('WAVEfmt ', 8); h.writeUInt32LE(16, 16); h.writeUInt16LE(1, 20);
  h.writeUInt16LE(ch, 22); h.writeUInt32LE(fs, 24); h.writeUInt32LE(fs * 2 * ch, 28); h.writeUInt16LE(2 * ch, 32); h.writeUInt16LE(16, 34);
  h.write('data', 36); h.writeUInt32LE(data.length, 40); return Buffer.concat([h, data]);
}

/** Semelhança entre duas transcrições (0–1): maior subsequência comum de palavras / tamanho da referência. */
export function semelhanca(ref, hip) {
  const norm = (t) => (t || '').toLowerCase().normalize('NFD').replace(/[̀-ͯ]/g, '').replace(/[^a-z0-9 ]/g, ' ').split(/\s+/).filter(Boolean);
  const a = norm(ref), b = norm(hip); if (!a.length) return null;
  const dp = Array.from({ length: a.length + 1 }, () => new Int32Array(b.length + 1));
  for (let i = 1; i <= a.length; i++) for (let j = 1; j <= b.length; j++) dp[i][j] = a[i - 1] === b[j - 1] ? dp[i - 1][j - 1] + 1 : Math.max(dp[i - 1][j], dp[i][j - 1]);
  return +(dp[a.length][b.length] / a.length).toFixed(2);
}
