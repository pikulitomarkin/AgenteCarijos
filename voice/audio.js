import OpusScript from 'opusscript';

// WhatsApp: Opus 48 kHz. OpenAI Realtime: PCM16 24 kHz mono.
export const RTP_RATE = 48000;
export const FRAME_SAMPLES = 960; // 20 ms a 48 kHz

// CTLs do libopus (opus_defines.h)
const SET_BITRATE = 4002, SET_COMPLEXITY = 4010, SET_INBAND_FEC = 4012, SET_PACKET_LOSS_PERC = 4014, SET_SIGNAL = 4024;
const SIGNAL_VOICE = 3001;
const OPUS_BITRATE = Number(process.env.VOICE_OPUS_BITRATE || 40000);

/**
 * Encoder/decoder Opus. O padrão do libopus era ~52 kbps sem FEC; 40 kbps já é transparente para
 * voz, e o FEC (redundância do quadro anterior) deixa o celular reconstruir pacotes perdidos na
 * internet em vez de "picotar".
 */
export function createOpus() {
  const enc = new OpusScript(48000, 1, OpusScript.Application.VOIP);
  const dec = new OpusScript(48000, 1, OpusScript.Application.VOIP);
  enc.encoderCTL(SET_BITRATE, OPUS_BITRATE);
  enc.encoderCTL(SET_COMPLEXITY, 10);
  enc.encoderCTL(SET_SIGNAL, SIGNAL_VOICE);
  enc.encoderCTL(SET_INBAND_FEC, 1);
  enc.encoderCTL(SET_PACKET_LOSS_PERC, 10);
  return {
    /** Opus → Int16Array mono 48 kHz */
    decode(payload) {
      const pcm = dec.decode(payload);
      return new Int16Array(pcm.buffer, pcm.byteOffset, pcm.byteLength / 2);
    },
    /** Int16Array de 960 amostras (20 ms) → Opus */
    encode(frame) {
      return enc.encode(Buffer.from(frame.buffer, frame.byteOffset, frame.byteLength), FRAME_SAMPLES);
    },
    close() { enc.delete(); dec.delete(); },
  };
}

/**
 * Filtro FIR meia-banda (63 coeficientes, janela de Kaiser β=7, ~70 dB de rejeição, corte em 12 kHz
 * a 48 kHz). Substitui a interpolação linear / média de pares, que deixavam a voz abafada e criavam
 * "espelhos" agudos (aliasing) que soam metálicos e gastam bits do Opus à toa.
 * Num meia-banda metade dos coeficientes é zero: custo de ~32 multiplicações por amostra.
 */
const TAPS = 63, CENTER = 31;
const HB = (() => {
  const bessel0 = (x) => { let s = 1, t = 1; for (let k = 1; k < 30; k++) { t *= (x / (2 * k)) ** 2; s += t; } return s; };
  const beta = 7, h = new Float64Array(TAPS);
  for (let k = 0; k < TAPS; k++) {
    const n = k - CENTER;
    const sinc = n === 0 ? 0.5 : Math.sin(Math.PI * n / 2) / (Math.PI * n);
    h[k] = sinc * bessel0(beta * Math.sqrt(1 - (n / CENTER) ** 2)) / bessel0(beta);
  }
  return h;
})();
// Fase não trivial (offsets ímpares do centro = índices pares), já com ganho 2 da interpolação.
const UP_TAPS = Float64Array.from({ length: (TAPS + 1) / 2 }, (_, j) => 2 * HB[2 * j]);
const UP_DELAY = (CENTER - 1) / 2; // a outra fase é só atraso
const clip16 = (v) => (v > 32767 ? 32767 : v < -32768 ? -32768 : Math.round(v));

/** 24 kHz → 48 kHz com estado (chamar sempre na mesma instância para o fluxo ficar contínuo). */
export class Up2 {
  constructor() { this.hist = new Float64Array(UP_TAPS.length - 1); }
  process(src) {
    const H = this.hist.length, ext = new Float64Array(H + src.length);
    ext.set(this.hist); for (let i = 0; i < src.length; i++) ext[H + i] = src[i];
    const out = new Int16Array(src.length * 2);
    for (let n = 0; n < src.length; n++) {
      const p = H + n;
      let acc = 0;
      for (let j = 0; j < UP_TAPS.length; j++) acc += UP_TAPS[j] * ext[p - j];
      out[2 * n] = clip16(acc);
      out[2 * n + 1] = clip16(ext[p - UP_DELAY]);
    }
    this.hist = ext.slice(ext.length - H);
    return out;
  }
}

/** 48 kHz → 24 kHz com estado (blocos de tamanho par). */
export class Down2 {
  constructor() { this.hist = new Float64Array(TAPS - 1); }
  process(src) {
    const H = this.hist.length, ext = new Float64Array(H + src.length);
    ext.set(this.hist); for (let i = 0; i < src.length; i++) ext[H + i] = src[i];
    const out = new Int16Array(src.length >> 1);
    for (let n = 0; n < out.length; n++) {
      const p = H + 2 * n + 1; // amostra mais nova usada por esta saída
      let acc = 0.5 * ext[p - CENTER];
      for (let k = 0; k < TAPS; k += 2) acc += HB[k] * ext[p - k];
      out[n] = clip16(acc);
    }
    this.hist = ext.slice(ext.length - H);
    return out;
  }
}

/** 48 kHz → 24 kHz (média de pares). Só para gravação de diagnóstico, sem estado. */
export function down48to24(src) {
  const out = new Int16Array(src.length >> 1);
  for (let i = 0; i < out.length; i++) out[i] = (src[2 * i] + src[2 * i + 1]) >> 1;
  return out;
}

/** 24 kHz → 48 kHz (interpolação linear). Usado só pelo teste loopback para "falar" no microfone simulado. */
export function up24to48(src, prev = 0) {
  const out = new Int16Array(src.length * 2);
  let last = prev;
  for (let i = 0; i < src.length; i++) {
    out[2 * i] = (last + src[i]) >> 1;
    out[2 * i + 1] = src[i];
    last = src[i];
  }
  return out;
}

export const b64ToInt16 = (b64) => {
  const buf = Buffer.from(b64, 'base64');
  return new Int16Array(buf.buffer, buf.byteOffset, buf.byteLength / 2);
};
export const int16ToB64 = (arr) => Buffer.from(arr.buffer, arr.byteOffset, arr.byteLength).toString('base64');
