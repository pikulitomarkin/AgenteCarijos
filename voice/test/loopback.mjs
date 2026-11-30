/**
 * Teste de ponta a ponta do serviço de voz SEM a Meta: um par WebRTC faz o papel do
 * WhatsApp do paciente, "fala" frases geradas por TTS e grava a resposta do agente.
 *   node voice/test/loopback.mjs "Quanto custa a consulta com cardiologista particular?"
 * Sintaxe das falas: "parte 1 | parte 2" = pausa de 0,8 s no meio da frase; "parte 1 |1.2| parte 2" = pausa de 1,2 s;
 *   ">fala" = fala POR CIMA do agente, 2,5 s depois de ele começar a responder (testa barge-in: "Uhum" não deve cortar).
 * Variáveis:
 *   LOOPBACK_GAIN=0.3            microfone baixo
 *   LOOPBACK_NOISE=tv|rua|musica ruído de fundo contínuo no microfone (LOOPBACK_NOISE_DB=-18, relativo à voz)
 *   LOOPBACK_SALVAR=1            salva voice/test/loopback-*.wav (esq = microfone, dir = o que o celular ouviu)
 *   LOOPBACK_TRANSCREVER=0       não transcreve as respostas (mais rápido)
 * No fim imprime as métricas: intervalo/jitter dos pacotes, underruns, latência de resposta,
 * vezes em que o agente falou por cima, atraso do event loop, espectro e estalos (OpenAI x celular).
 */
import 'dotenv/config';
import { writeFileSync, mkdirSync } from 'fs';
import { monitorEventLoopDelay } from 'perf_hooks';
import { RTCPeerConnection, MediaStreamTrack, RtpPacket, RtpHeader, useOPUS } from 'werift';
import { createOpus, up24to48, b64ToInt16, FRAME_SAMPLES } from '../audio.js';
import { supabase } from '../../services/supabase.js';
import { quantis, media, rms, faixas, estalos, wav, semelhanca } from './metricas.mjs';

process.env.VOICE_NO_SERVER = '1';
const { handleCallEvent } = await import('../server.js');

const FALAS = process.argv.slice(2).length ? process.argv.slice(2) : ['Oi, bom dia! Quanto custa a consulta com cardiologista particular?'];
const FROM = '5511988000099';
const GANHO = Number(process.env.LOOPBACK_GAIN || 1); // <1 simula microfone baixo
const RUIDO = process.env.LOOPBACK_NOISE || '';
const RUIDO_DB = Number(process.env.LOOPBACK_NOISE_DB || -18);
const TRANSCREVER = process.env.LOOPBACK_TRANSCREVER !== '0';
const FALA_RMS = 250; // quadro com voz do agente no celular
const sleep = (ms) => new Promise(r => setTimeout(r, ms));
const now = () => performance.now();
const dir = new URL('./', import.meta.url);
mkdirSync(dir, { recursive: true });
const elDelay = monitorEventLoopDelay({ resolution: 10 }); elDelay.enable();

async function tts(text, voice = 'alloy', instructions = 'Fale em português do Brasil, como um paciente ao telefone.') {
  const r = await fetch('https://api.openai.com/v1/audio/speech', {
    method: 'POST',
    headers: { Authorization: `Bearer ${process.env.OPENAI_API_KEY}`, 'Content-Type': 'application/json' },
    body: JSON.stringify({ model: 'gpt-4o-mini-tts', voice, input: text, response_format: 'pcm', instructions }),
  });
  if (!r.ok) throw new Error(`TTS ${r.status}: ${await r.text()}`);
  const buf = Buffer.from(await r.arrayBuffer());
  return new Int16Array(buf.buffer, buf.byteOffset, buf.byteLength / 2); // PCM 24k
}
async function transcrever(wavBuf) {
  const fd = new FormData();
  fd.append('file', new Blob([wavBuf], { type: 'audio/wav' }), 'a.wav');
  fd.append('model', 'gpt-4o-mini-transcribe'); fd.append('language', 'pt');
  const r = await fetch('https://api.openai.com/v1/audio/transcriptions', { method: 'POST', headers: { Authorization: `Bearer ${process.env.OPENAI_API_KEY}` }, body: fd });
  return (await r.json()).text;
}
const junta = (chunks) => { const o = new Int16Array(chunks.reduce((n, c) => n + c.length, 0)); let k = 0; for (const c of chunks) { o.set(c, k); k += c.length; } return o; };

// ---------- ruído de fundo (48 kHz, em loop) ----------
async function gerarRuido(tipo) {
  const alvo = 3000 * 10 ** (RUIDO_DB / 20) * GANHO, N = 48000 * 20;
  let x = new Float64Array(N);
  if (tipo === 'rua') { // ruído rosa-ish com variação lenta (trânsito)
    let b0 = 0, b1 = 0; for (let i = 0; i < N; i++) { const w = Math.random() * 2 - 1; b0 = 0.99 * b0 + 0.1 * w; b1 = 0.9 * b1 + 0.3 * w; x[i] = (b0 + b1) * (0.7 + 0.3 * Math.sin(2 * Math.PI * i / 48000 / 3)); }
  } else if (tipo === 'musica') { // acordes com harmônicos
    const acordes = [[262, 330, 392], [220, 262, 330], [175, 220, 262], [196, 247, 294]];
    for (let i = 0; i < N; i++) { const c = acordes[Math.floor(i / 48000) % 4]; let v = 0; for (const f of c) for (let h = 1; h <= 3; h++) v += Math.sin(2 * Math.PI * f * h * i / 48000) / h; x[i] = v * (0.6 + 0.4 * Math.exp(-((i % 24000) / 9000))); }
  } else { // tv: outra pessoa falando ao fundo
    const fala = await tts('Boa noite. No jornal de hoje: a previsão do tempo indica chuva forte para o fim de semana em toda a região metropolitana, e o trânsito na avenida principal segue lento por causa das obras. Agora, os destaques do esporte.', 'onyx', 'Fale como um apresentador de telejornal brasileiro.');
    const up = up24to48(fala); x = new Float64Array(N); for (let i = 0; i < N; i++) x[i] = up[i % (up.length + 24000)] || 0;
  }
  const g = alvo / (rms(x) || 1); return Int16Array.from(x, v => Math.max(-32768, Math.min(32767, Math.round(v * g))));
}
const ruido = RUIDO ? await gerarRuido(RUIDO) : null;
let ruidoPos = 0;

// ---------- "celular do paciente" ----------
const opus = createOpus();
const caller = new RTCPeerConnection({ codecs: { audio: [useOPUS()] }, iceUseIpv6: false });
const micTrack = new MediaStreamTrack({ kind: 'audio' });
caller.addTransceiver(micTrack, { direction: 'sendrecv' });
const rx = []; // pacotes que chegaram no celular
let ultimaFalaAgente = 0;
caller.ontrack = ({ track }) => track.onReceiveRtp.subscribe((rtp) => {
  try {
    const pcm = Int16Array.from(opus.decode(rtp.payload)), t = now(), e = rms(pcm);
    rx.push({ t, ts: rtp.header.timestamp, marker: rtp.header.marker, pcm, e });
    if (e > FALA_RMS) ultimaFalaAgente = t;
  } catch { /* */ }
});
await caller.setLocalDescription(await caller.createOffer());
await new Promise(r => { if (caller.iceGatheringState === 'complete') r(); caller.iceGatheringStateChange.subscribe(s => s === 'complete' && r()); setTimeout(r, 3000); });

const acoes = [];
const T0 = now();
const session = await handleCallEvent(
  { event: 'connect', id: `teste-${Date.now()}`, from: FROM, session: { sdp_type: 'offer', sdp: caller.localDescription.sdp } },
  { answerFn: async (id, action, sdp) => { acoes.push(action); if (action === 'accept') await caller.setRemoteDescription({ type: 'answer', sdp }); return { success: true }; } },
);
if (!session || session.ended) { console.error('❌ serviço não atendeu a ligação'); process.exit(1); }
console.log(`atendida em ${Math.round(now() - T0)} ms — ações Meta simuladas: ${acoes.join(' → ')}`);

// ---------- instrumentação do serviço (funciona com a versão antiga e a nova do call.js) ----------
const tx = []; // pacotes enviados pelo serviço
const origWrite = session.track.writeRtp.bind(session.track);
session.track.writeRtp = (pkt) => { tx.push({ t: now(), ts: pkt.header.timestamp, marker: pkt.header.marker, item: session.playingItem }); return origWrite(pkt); };
const bruto = new Map(); // áudio original da OpenAI por item (PCM 24k)
session.rt.on('audio', (b64, item) => { if (!bruto.has(item)) bruto.set(item, []); bruto.get(item).push(Int16Array.from(b64ToInt16(b64))); });
const truncagens = [];
const origTrunc = session.rt.truncate.bind(session.rt);
session.rt.truncate = (item, ms) => { truncagens.push({ t: now(), item, ms }); return origTrunc(item, ms); };
const evs = []; // eventos do servidor (para decompor a latência)
const TIPOS = new Set(['input_audio_buffer.speech_started', 'input_audio_buffer.speech_stopped', 'input_audio_buffer.committed', 'conversation.item.input_audio_transcription.completed', 'response.created', 'response.done', 'response.output_audio.delta']);
session.rt.ws.on('message', (raw) => { const s = raw.toString(); const m = /"type":"([^"]+)"/.exec(s); if (m && TIPOS.has(m[1])) evs.push({ t: now(), type: m[1] }); });

// Como num celular de verdade, o microfone manda áudio o tempo todo (silêncio ou ruído quando ninguém fala).
let seq = 1, ts = 0; const ssrc = 12345;
let fila = new Int16Array(0), filaOff = 0;
const micLog = []; // { t, pcm } para a gravação
const falas = []; // { inicio, fim, texto }
let falaAtual = null;
const mic = setInterval(() => {
  const frame = new Int16Array(FRAME_SAMPLES);
  if (filaOff + FRAME_SAMPLES <= fila.length) {
    frame.set(fila.subarray(filaOff, filaOff + FRAME_SAMPLES)); filaOff += FRAME_SAMPLES;
    if (falaAtual && rms(frame) > 100) falaAtual.fim = now() + 20;
  }
  if (ruido) for (let i = 0; i < FRAME_SAMPLES; i++) { const v = frame[i] + ruido[ruidoPos]; frame[i] = v > 32767 ? 32767 : v < -32768 ? -32768 : v; ruidoPos = (ruidoPos + 1) % ruido.length; }
  micLog.push({ t: now(), pcm: frame });
  const h = new RtpHeader({ payloadType: 111, sequenceNumber: seq++ & 0xffff, timestamp: (ts += FRAME_SAMPLES) >>> 0, ssrc });
  micTrack.writeRtp(new RtpPacket(h, opus.encode(frame)));
}, 20);

async function falar(pcm24, texto) {
  if (GANHO !== 1) pcm24 = pcm24.map(v => v * GANHO);
  falaAtual = { inicio: now(), fim: now(), texto };
  fila = up24to48(pcm24); filaOff = 0;
  while (filaOff + FRAME_SAMPLES <= fila.length) await sleep(20);
  falas.push(falaAtual); falaAtual = null;
}
/** Espera o agente responder e ficar quieto por `quieto` ms (as ferramentas podem fazer pausas no meio). */
async function esperarAgente({ quieto = 4500, maxInicio = 15000, max = 120000, interromperMs = 0 } = {}) {
  const t0 = now();
  while (now() - t0 < maxInicio && ultimaFalaAgente < t0) await sleep(50);
  if (interromperMs) { await sleep(interromperMs); return { inicio: t0, fim: now() }; }
  while (now() - t0 < max && ultimaFalaAgente >= t0 && now() - ultimaFalaAgente < quieto) await sleep(50);
  return { inicio: t0, fim: now() };
}

const interrompe = (i) => (FALAS[i]?.startsWith('>') ? { interromperMs: 2500 } : {});
const turnos = [{ quem: 'agente (saudação)', janela: await esperarAgente({ quieto: 2500, ...interrompe(0) }) }];
for (const [i, falaBruta] of FALAS.entries()) {
  const fala = falaBruta.replace(/^>/, '');
  // "a | b" = pausa de 0,8 s; "a |1.2| b" = pausa de 1,2 s
  const tok = fala.split(/\|([\d.]+)\||\|/);
  const textos = tok.filter((_, i) => i % 2 === 0).map(t => t.trim());
  const pausas = tok.filter((_, i) => i % 2 === 1).map(p => Number(p || 0.8));
  const partes = await Promise.all(textos.map(p => tts(p)));
  const total = partes.reduce((n, p) => n + p.length, 0) + pausas.reduce((n, p) => n + Math.round(24000 * p), 0);
  const junto = new Int16Array(total);
  let o = 0; partes.forEach((p, k) => { junto.set(p, o); o += p.length; if (k < pausas.length) o += Math.round(24000 * pausas[k]); });
  await falar(junto, falaBruta);
  turnos.push({ quem: 'paciente', texto: falaBruta });
  turnos.push({ quem: 'agente', janela: await esperarAgente(interrompe(i + 1)) });
}
clearInterval(mic);
await session.end('teste terminou');
elDelay.disable();

// ---------- transcrição por turno ----------
for (const t of turnos) {
  if (t.janela) {
    const pcm = junta(rx.filter(p => p.t >= t.janela.inicio && p.t <= t.janela.fim).map(p => p.pcm));
    const seg = (pcm.length / 48000).toFixed(1);
    console.log(`🔊 ${t.quem} (${seg}s de áudio): ${TRANSCREVER && pcm.length > 4800 ? await transcrever(wav(pcm, 48000)) : '(sem transcrição)'}`);
  } else console.log(`🗣  ${t.quem}: ${t.texto}`);
}
console.log('ferramentas usadas:', session.stats.tools.map(t => t.name).join(', ') || '-', '| RTP in/out:', session.stats.rtpIn, session.stats.rtpOut);
console.log('transcrição do serviço:', JSON.stringify(session.transcript));

// ---------- métricas ----------
const M = { cenario: { falas: FALAS.length, ganho: GANHO, ruido: RUIDO || null, ruidoDb: RUIDO ? RUIDO_DB : null } };
// 1) envio: intervalo real entre pacotes e deriva do relógio (timestamp RTP x tempo real)
{
  const iv = []; for (let i = 1; i < tx.length; i++) if (!tx[i].marker && ((tx[i].ts - tx[i - 1].ts) >>> 0) === FRAME_SAMPLES) iv.push(tx[i].t - tx[i - 1].t);
  // deriva: em cada fala contínua, quanto o envio atrasou em relação ao timestamp RTP
  const derivas = []; let ini = 0;
  for (let i = 1; i <= tx.length; i++) {
    if (i === tx.length || tx[i].marker || ((tx[i].ts - tx[i - 1].ts) >>> 0) !== FRAME_SAMPLES) {
      if (i - ini >= 50) { const dur = (tx[i - 1].ts - tx[ini].ts) / 48; derivas.push(((tx[i - 1].t - tx[ini].t) - dur) / (dur / 1000)); }
      ini = i;
    }
  }
  // underrun: a fala de um mesmo item parou (fila vazia) e voltou depois
  let underruns = 0; for (let i = 1; i < tx.length; i++) if (tx[i].marker && tx[i].item && tx[i].item === tx[i - 1].item) underruns++;
  const [p50, p95, p99, max] = quantis(iv);
  M.envio = { pacotes: tx.length, intervaloMs: { p50, p95, p99, max }, derivaMsPorSegundo: media(derivas), underruns };
}
// 2) chegada no celular: jitter e pacotes que perderiam o prazo num buffer fixo de 60 ms
{
  const lat = []; let atrasados = 0, total = 0; const jit = []; let ini = 0;
  for (let i = 1; i <= rx.length; i++) {
    if (i === rx.length || rx[i].marker || ((rx[i].ts - rx[i - 1].ts) >>> 0) !== FRAME_SAMPLES) {
      for (let k = ini; k < i; k++) {
        const l = (rx[k].t - rx[ini].t) - ((rx[k].ts - rx[ini].ts) >>> 0) / 48;
        lat.push(l); total++; if (l > 60) atrasados++;
        if (k > ini) jit.push(Math.abs((rx[k].t - rx[k - 1].t) - 20));
      }
      ini = i;
    }
  }
  const [p50, p95, p99, max] = quantis(jit);
  M.chegada = { jitterMs: { p50, p95, p99, max }, atrasoMaxMs: quantis(lat, [1])[0], perdemPrazo60ms: total ? +(100 * atrasados / total).toFixed(1) + '%' : null };
}
// 3) turnos: latência (fim da fala do paciente → 1º áudio do agente no celular) e falas por cima
{
  const onsets = []; let ult = -1e9;
  for (const p of rx) { if (p.e > FALA_RMS) { if (p.t - ult > 600) onsets.push(p.t); ult = p.t; } }
  const latencias = [], porCima = [];
  const interrupcoes = [];
  falas.forEach((f, i) => {
    const prox = falas[i + 1]?.inicio ?? Infinity;
    if (f.texto.startsWith('>')) { // falou por cima: quanto tempo o agente levou para calar (≥ 400 ms sem voz)
      const voz = rx.filter(p => p.t >= f.inicio && p.t < f.fim + 3000 && p.e > FALA_RMS).map(p => p.t);
      let calou = null, ult = f.inicio; for (const t of voz) { if (t - ult >= 400) { calou = ult; break; } ult = t; }
      if (calou == null && (voz.length === 0 || f.fim + 3000 - ult >= 400)) calou = ult;
      interrupcoes.push({ fala: f.texto.slice(1, 30), agenteCalouEmMs: calou == null ? 'não calou' : Math.round(calou - f.inicio) });
      return;
    }
    const o = onsets.find(x => x > f.fim && x < prox); if (o) latencias.push(Math.round(o - f.fim));
    for (const x of onsets) if (x > f.inicio + 300 && x < f.fim) porCima.push({ fala: f.texto.slice(0, 40), emMs: Math.round(x - f.inicio) });
  });
  const cortes = truncagens.map(tr => {
    const f = falas.find(x => tr.t >= x.inicio - 200 && tr.t <= x.fim + 1500);
    return f ? 'paciente falando' : 'sem fala do paciente (falso)';
  });
  M.turnos = { latenciaMs: { media: media(latencias), valores: latencias }, agenteEntrouComPacienteFalando: porCima.length, detalhes: porCima, cortesDoAgente: cortes, interrupcoes };
  // decomposição: fim da fala (servidor) → transcrição → 1º áudio
  const dec = [];
  for (const e of evs.filter(e => e.type === 'input_audio_buffer.speech_stopped')) {
    const tr = evs.find(x => x.type === 'conversation.item.input_audio_transcription.completed' && x.t > e.t);
    const au = evs.find(x => x.type === 'response.output_audio.delta' && x.t > e.t);
    if (au) dec.push({ ateTranscricao: tr && tr.t < au.t ? Math.round(tr.t - e.t) : null, ateAudio: Math.round(au.t - e.t) });
  }
  M.turnos.servidor = dec;
}
// 4) event loop
M.eventLoopMs = { p50: +(elDelay.percentile(50) / 1e6).toFixed(1), p99: +(elDelay.percentile(99) / 1e6).toFixed(1), max: +(elDelay.max / 1e6).toFixed(1) };
// 5) qualidade: áudio original da OpenAI (24k) x o que o celular ouviu (48k)
{
  const orig = junta([...bruto.values()].flat());
  const ouvido = junta(rx.filter(p => p.e > 50).map(p => p.pcm));
  M.audio = { openai24k: { ...faixas(orig, 24000), estalos: estalos(orig, 24000) }, celular48k: { ...faixas(ouvido, 48000), estalos: estalos(ouvido, 48000) } };
  if (TRANSCREVER && orig.length > 24000 * 2) {
    const [a, b] = await Promise.all([transcrever(wav(orig, 24000)), transcrever(wav(ouvido, 48000))]);
    M.audio.inteligibilidade = semelhanca(a, b);
  }
}
console.log('METRICAS ' + JSON.stringify(M));

if (process.env.LOOPBACK_SALVAR === '1') {
  const base = (t) => Math.max(0, Math.round((t - T0) * 48));
  const fim = Math.max(base(micLog.at(-1)?.t || T0), base(rx.at(-1)?.t || T0)) + 960;
  const st = new Int16Array(2 * fim);
  for (const m of micLog) { const b = base(m.t); for (let i = 0; i < m.pcm.length && b + i < fim; i++) st[2 * (b + i)] = m.pcm[i]; }
  let anc = 0; for (let i = 0; i < rx.length; i++) { // fala contínua: posiciona pelo timestamp RTP a partir da chegada do 1º pacote
    if (i === 0 || rx[i].marker || ((rx[i].ts - rx[i - 1].ts) >>> 0) !== FRAME_SAMPLES) anc = i;
    const b = base(rx[anc].t) + (((rx[i].ts - rx[anc].ts) >>> 0)); for (let k = 0; k < rx[i].pcm.length && b + k < fim; k++) st[2 * (b + k) + 1] = rx[i].pcm[k];
  }
  const f = new URL(`loopback-${Date.now()}.wav`, dir); writeFileSync(f, wav(st, 48000, 2)); console.log('gravação:', f.pathname);
}

// limpeza da conversa de teste
const { data: cs } = await supabase.from('ai_conversations').select('id').eq('patient_phone', FROM);
const ids = (cs || []).map(c => c.id);
if (ids.length) { await supabase.from('ai_audit_log').delete().in('conversation_id', ids); await supabase.from('ai_messages').delete().in('conversation_id', ids); await supabase.from('ai_conversations').delete().in('id', ids); }
await caller.close();
process.exit(0);
