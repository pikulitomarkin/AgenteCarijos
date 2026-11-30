import { RTCPeerConnection, MediaStreamTrack, RtpPacket, RtpHeader, useOPUS } from 'werift';
import { randomInt } from 'crypto';
import { mkdirSync, writeFileSync } from 'fs';
import { createOpus, Up2, Down2, b64ToInt16, int16ToB64, FRAME_SAMPLES } from './audio.js';
import { RealtimeSession } from './realtime.js';
import { fmtUsd, fmtBrl } from './custo.js';
import { buildVoiceInstructions } from '../services/aiAgent.js';
import { supabase } from '../services/supabase.js';
import { registrarCustoVoz } from '../services/custoIa.js';

const PORT_RANGE = (process.env.VOICE_UDP_PORTS || '40000-40199').split('-').map(Number);
const PUBLIC_IP = process.env.VOICE_PUBLIC_IP; // IP público do servidor, anunciado no ICE
const MAX_CALL_MS = Number(process.env.VOICE_MAX_CALL_MS || 10 * 60 * 1000);
const SILENCE_HANGUP_MS = 60 * 1000;
const AGC_TARGET = 3000, AGC_MAX_GAIN = 6;
// VAD local: voz = energia ≥ 15 dB acima do piso (percentil 20 dos últimos 8 s). Um piso por mínimo
// seguia as pausas entre palavras da TV, que então contava como "paciente falando".
const VAD_FLOOR_FRAMES = 400, VAD_RATIO = 5.6, VAD_MIN_RMS = 120;
// Nível da voz do paciente (aprendido nas falas dele): só conta como "paciente" o quadro a até -12 dB
// desse nível. Separa a voz perto do microfone da TV/conversa ao fundo, que fica bem mais baixa.
// Antes de conhecer a voz dele (1ª fala): ≥ 18 dB acima da mediana do som dos últimos 8 s (medido:
// TV a -18 dB tem pico de 5,5x a mediana; a voz do paciente fica ~15x acima).
const PATIENT_REL = 0.25, FIRST_TURN_RATIO = 8;
// Saída: o envio segue o relógio real (não o setInterval, que atrasava ~1,5% e esvaziava o buffer do celular).
const SILENCE_MS = Number(process.env.VOICE_SILENCE_MS || 1100);
const PREBUFFER_MS = Number(process.env.VOICE_PREBUFFER_MS || 80); // acumula um pouco antes de começar cada fala
const PREBUFFER_MAX_WAIT_MS = 200;
const MAX_BEHIND_SLOTS = 25; // travou >500 ms: pula o atraso em vez de despejar tudo de uma vez
// Barge-in: o paciente só corta o agente com fala sustentada (servidor detectou fala E o microfone
// tem ≥ BARGE_MS de voz no nível da voz do paciente). TV, barulho e "uhum"/"sim" curtos (300–600 ms)
// não interrompem; uma frase de verdade corta o agente ~0,7 s depois de começar.
const BARGE_MS = Number(process.env.VOICE_BARGE_MS || 650);
const BARGE_WINDOW_MS = 1500;
const HOLD_MAX_MS = 1000; // segura o início da fala do agente enquanto o paciente ainda fala
const FILLER_RE = /^(u+h+u+m+|a+h+a+m+|h+u+m+|h+m+|a+h+|e+h+|é+|hã+|aham|uhum|ã+h*)?[\s.,!?…]*$/i;
// Gravação SÓ para números de teste (diagnóstico de áudio): VOICE_DEBUG_PHONES=5543...,5531...
const DEBUG_PHONES = (process.env.VOICE_DEBUG_PHONES || '').split(',').map(x => x.trim()).filter(Boolean);
const REC_DIR = new URL('./gravacoes/', import.meta.url);
const BYE_RE = /\b(tchau|até (logo|mais|breve|a próxima)|era s[óo] isso|obrigad[oa],? (tchau|era s[óo])|bom dia pra voc[êe]|boa tarde pra voc[êe]|valeu,? tchau)\b/i;
const GREETING = 'Atenda a ligação agora, em uma frase curta: cumprimente, diga que é a assistente virtual da Clínica Carijós e pergunte com quem está falando. Só isso; não pergunte mais nada.';

/**
 * Uma ligação: WebRTC com o WhatsApp de um lado, OpenAI Realtime do outro.
 * Áudio que chega: Opus 48k → PCM 24k → Realtime. Áudio que sai: PCM 24k → 48k → Opus (20 ms por pacote).
 */
export class CallSession {
  constructor({ callId, from, onEnd }) {
    this.callId = callId;
    this.from = from;
    this.onEnd = onEnd;
    this.opus = createOpus();
    this.outQueue = []; // { itemId, pcm: Int16Array 48k, off } pendentes de tocar
    this.up = new Up2(); this.down = new Down2(); this.upItem = null;
    this.receivedMs = {};
    this.vad = { hist: new Float32Array(VAD_FLOOR_FRAMES), n: 0, floor: 40, median: 40, recent: [] }; // VAD local (antes do AGC)
    this.barge = null; this.holdSince = 0; this.prebufSince = 0;
    this.pendingReply = null;
    this.speechRef = 0; this.turnRms = []; this.turnVoiced = 0; this.lastTurnVoiced = 99; this.voicedByItem = {}; this.lastPatientAt = 0;
    this.serverSpeaking = false; this.commits = 0; this.recentPatient = [];
    this.seq = randomInt(0, 65535);
    this.ts = randomInt(0, 2 ** 31);
    this.ssrc = randomInt(1, 2 ** 31);
    this.talking = false;
    this.playingItem = null;
    this.playedMs = {};
    this.lastVoiceAt = Date.now();
    this.ended = false;
    this.gain = 1.5;
    this.transcript = [];
    this.stats = { rtpIn: 0, rtpOut: 0, tools: [], underruns: 0, catchUp: 0, maxLateMs: 0, barge: 0, bargeIgnored: 0, fillers: 0, noise: 0, preCancel: 0 };
    this.debug = DEBUG_PHONES.includes(from);
    this.rec = this.debug ? { in: [], out: [] } : null; // in: [slot, pcm24] alinhado ao relógio de saída
  }

  /** Recebe a oferta SDP do WhatsApp e devolve a resposta SDP. */
  async answer(offerSdp) {
    const instructions = await buildVoiceInstructions(this.from).catch(() => '');
    this.rt = new RealtimeSession({ instructions, patientPhone: this.from });
    const rtReady = this.rt.ready;

    this.pc = new RTCPeerConnection({
      codecs: { audio: [useOPUS({ parameters: 'minptime=10;useinbandfec=1' })] },
      icePortRange: PORT_RANGE,
      iceAdditionalHostAddresses: PUBLIC_IP ? [PUBLIC_IP] : undefined,
      iceUseIpv6: false,
    });
    this.track = new MediaStreamTrack({ kind: 'audio' });
    this.pc.ontrack = ({ track }) => track.onReceiveRtp.subscribe((rtp) => this.onRtp(rtp));
    this.pc.connectionStateChange.subscribe((s) => { if (s === 'failed' || s === 'closed') this.end(`webrtc ${s}`); });

    await this.pc.setRemoteDescription({ type: 'offer', sdp: offerSdp });
    const tr = this.pc.getTransceivers().find(t => t.kind === 'audio');
    tr.setDirection('sendrecv');
    tr.sender.replaceTrack(this.track);
    await this.pc.setLocalDescription(await this.pc.createAnswer());
    await waitGathering(this.pc);
    this.payloadType = tr.codecs?.[0]?.payloadType ?? 111;

    this.wireRealtime();
    await rtReady;
    return this.pc.localDescription.sdp;
  }

  /** Depois do "accept" na Meta: começa a mandar áudio e o agente cumprimenta. */
  start() {
    this.startedAt = Date.now();
    this.clock0 = performance.now(); this.slot = 0; this.ts0 = this.ts;
    // Timer de 10 ms só "acorda" o envio; quantos pacotes mandar é calculado pelo relógio real.
    this.timer = setInterval(() => this.pump(), 10);
    this.rt.greet(GREETING);
    this.maxTimer = setTimeout(() => this.end('tempo máximo'), MAX_CALL_MS);
  }

  wireRealtime() {
    this.rt.on('audio', (b64, itemId) => {
      if (this.muted) return; // resto de uma resposta já cortada (barge-in)
      if (itemId !== this.upItem) { this.up = new Up2(); this.upItem = itemId; }
      const pcm24 = b64ToInt16(b64);
      this.receivedMs[itemId] = (this.receivedMs[itemId] || 0) + pcm24.length / 24;
      this.outQueue.push({ itemId, pcm: this.up.process(pcm24), off: 0 });
    });
    // O servidor ouviu fala: vira "candidato a barge-in"; só corta se o microfone confirmar (onRtp).
    this.rt.on('speechStarted', () => {
      // A pessoa voltou a falar: a resposta pendente espera a próxima fala e sai junto com ela.
      if (this.pendingReply) this.pendingReply.heldUntil = performance.now() + 3000;
      this.serverSpeaking = true; this.speechAt = performance.now(); this.manualCommitted = false;
      // Resposta pedida mas ainda não tocada (paciente só fez uma pausa): cancela sem custo, nada foi ouvido.
      // Ela sai de novo, junto com o resto da fala, no próximo commit.
      // Exige voz do paciente no microfone agora (TV ao fundo também dispara o VAD do servidor).
      const patientNow = this.recentPatient.slice(-15).filter(Boolean).length >= 4;
      if (!this.talking && (this.rt.responseActive || this.outQueue.length) && this.commits > 0 && patientNow) {
        this.log('paciente voltou a falar antes de o agente começar: resposta cancelada');
        this.cutAgent(); this.stats.barge--; this.stats.preCancel++; this.needReply = true;
      // Na saudação não há barge-in: o "alô" do paciente por cima é natural e cortava a apresentação.
      } else if (this.agentBusy() && this.commits > 0) {
        const voiced = this.recentPatient.slice(-15).filter(Boolean).length; // fala já em curso antes do evento
        this.barge = { at: performance.now(), voiced };
        this.log(`fala detectada com o agente ocupado (candidato a barge-in, ${voiced * 20} ms de voz)`);
      }
      this.lastVoiceAt = Date.now();
    });
    this.rt.on('speechStopped', () => { this.serverSpeaking = false; });
    this.rt.on('committed', (itemId) => {
      // Depois de um commit manual o servidor continua achando que há fala (o ruído segue): mantém o estado.
      if (this.manualCommitted) { this.manualCommitted = false; this.speechAt = performance.now(); } else this.serverSpeaking = false;
      this.lastTurnVoiced = this.turnVoiced; this.voicedByItem[itemId] = this.turnVoiced; this.turnVoiced = 0; this.commits++;
      this.log(`commit ${itemId?.slice(-6)}: ${this.lastTurnVoiced * 20} ms de voz do paciente (ref ${Math.round(this.speechRef)}, mediana ${Math.round(this.vad.median)})`);
      // Aprende o nível da voz do paciente (percentil 75 dos quadros com voz desta fala), só em falas
      // que tiveram voz do paciente de fato (fala só de TV não pode puxar a referência para baixo).
      if (this.turnRms.length >= 15 && this.lastTurnVoiced >= 15) {
        const s = this.turnRms.sort((a, b) => a - b), p75 = s[Math.floor(s.length * 0.75)];
        this.speechRef = this.speechRef ? this.speechRef * 0.7 + p75 * 0.3 : p75;
      }
      this.turnRms = [];
    });
    this.rt.on('responseCreated', () => { this.muted = false; });
    this.rt.on('responseDone', () => this.tryReply());
    // Resposta pedida pelo realtime.js: só sai quando o agente terminou de falar e o paciente está quieto.
    this.rt.replyGate = (go, transcript, itemIds) => {
      // Fala sem nenhum quadro no nível da voz do paciente = ruído de fundo (TV, rua): não responde.
      if (this.speechRef && itemIds.every(id => (this.voicedByItem[id] ?? 99) < 3) && !this.needReply) { this.stats.noise++; this.log(`ignorado (ruído de fundo): "${transcript || ''}"`); return; }
      const prev = this.pendingReply;
      const text = [prev?.transcript, transcript].filter(Boolean).join(' ');
      this.pendingReply = { go: () => go(text || undefined), transcript: text, since: performance.now(), overlapped: !!prev?.overlapped || this.agentBusy() };
      this.tryReply();
    };
    this.rt.on('userText', (t) => {
      this.transcript.push({ role: 'user', content: t }); this.lastVoiceAt = Date.now();
      clearTimeout(this.byeTimer);
      this.userSaidBye = BYE_RE.test(t);
    });
    this.rt.on('agentText', (t) => {
      this.transcript.push({ role: 'assistant', content: t });
      // Garantia: os dois se despediram e o modelo não chamou encerrar_ligacao → desliga após 4 s de silêncio.
      if (this.userSaidBye && BYE_RE.test(t)) this.byeTimer = setTimeout(() => this.end('despedida'), 4000 + this.queuedMs());
    });
    this.rt.on('speechStarted', () => clearTimeout(this.byeTimer));
    this.rt.on('tool', (name, args, output) => this.stats.tools.push({ name, args, output }));
    // Desliga só depois de a despedida ser falada e tocada até o fim.
    this.rt.on('hangup', ({ falou }) => {
      if (falou) return this.endAfterPlayback('agente encerrou');
      this.rt.once('responseDone', () => this.endAfterPlayback('agente encerrou'));
      this.rt.greet('Despeça-se do paciente em uma frase curta e cordial. Não chame ferramentas.');
    });
    this.rt.on('error', (e) => console.error(`[voz ${this.callId}] realtime:`, e.message));
    this.rt.on('closed', () => this.end('realtime fechou'));
  }

  endAfterPlayback(motivo) {
    clearTimeout(this.byeTimer);
    this.byeTimer = setTimeout(() => this.end(motivo), this.queuedMs() + 1200);
  }

  /**
   * Controle automático de volume da voz do paciente: celular com microfone baixo chegava
   * com volume ~3x menor e o detector de fala achava que a pessoa tinha terminado.
   * Só ajusta nos quadros que o VAD local marcou como voz do paciente: antes ajustava em qualquer
   * som > 250 e, entre as falas, subia a TV/rua de fundo em até 6x (o servidor nunca via silêncio).
   */
  agc(pcm, rms, voiced) {
    if (voiced) {
      const desired = Math.min(AGC_MAX_GAIN, Math.max(1, AGC_TARGET / rms));
      this.gain += (desired - this.gain) * (desired < this.gain ? 0.5 : 0.1);
    }
    if (this.gain <= 1.01) return pcm;
    const out = new Int16Array(pcm.length);
    for (let i = 0; i < pcm.length; i++) {
      const v = pcm[i] * this.gain;
      out[i] = v > 30000 ? 30000 : v < -30000 ? -30000 : v;
    }
    return out;
  }

  log(msg) {
    if (this.debug) console.log(`[voz ${this.callId.slice(-8)}] +${((performance.now() - (this.clock0 || 0)) / 1000).toFixed(2)}s ${msg}`);
  }

  /** Agente falando, com áudio na fila ou gerando resposta. */
  agentBusy() { return this.outQueue.length > 0 || this.talking || !!this.rt?.responseActive; }

  /** Paciente falando agora, pelo VAD local (≥ 3 quadros de voz nos últimos 200 ms). */
  patientSpeaking() { return this.vad.recent.slice(-10).filter(Boolean).length >= 3; }

  tryReply() {
    const p = this.pendingReply;
    if (!p || (p.heldUntil && performance.now() < p.heldUntil)) return;
    if (this.agentBusy()) { p.overlapped = true; return; } // espera o agente terminar a fala atual
    // "uhum", "aham" ditos enquanto o agente falava não pedem resposta (ficam no contexto do modelo).
    if (p.overlapped && !this.needReply && FILLER_RE.test(p.transcript || '')) { this.pendingReply = null; this.stats.fillers++; this.log(`ignorado (concordância/ruído durante a fala): "${p.transcript || ''}"`); return; }
    if (this.patientSpeaking() && performance.now() - p.since < 1500) return;
    this.pendingReply = null; this.needReply = false;
    this.log(`pedindo resposta para: "${p.transcript || '(sem transcrição)'}"`);
    p.go();
  }

  /** Corta o agente: para o áudio, cancela a geração e informa ao modelo até onde foi ouvido. */
  cutAgent() {
    const item = this.playingItem || this.outQueue[0]?.itemId;
    const played = this.playedMs[item] || 0, received = this.receivedMs[item] || 0;
    // Se quase tudo já foi ouvido, não trunca (o servidor recusava: "audio content ... is already shorter").
    if (item && played > 0 && played < received - 100) this.rt.truncate(item, played);
    this.rt.cancel();
    this.muted = this.rt.responseActive; // descarta o áudio que ainda chegar desta resposta
    this.outQueue = []; this.talking = false;
    this.stats.barge++;
  }

  /** VAD local por quadro de 20 ms (energia relativa ao ruído de fundo). Devolve { rms, voiced }. */
  localVad(pcm48) {
    let sum = 0;
    for (let i = 0; i < pcm48.length; i += 2) sum += pcm48[i] * pcm48[i];
    const rms = Math.sqrt(sum / (pcm48.length / 2)), v = this.vad;
    v.hist[v.n % VAD_FLOOR_FRAMES] = rms; v.n++;
    if (v.n % 25 === 0) { // recalcula o piso a cada 0,5 s
      const h = Array.from(v.hist.subarray(0, Math.min(v.n, VAD_FLOOR_FRAMES))).sort((a, b) => a - b);
      v.floor = Math.max(10, h[Math.floor(h.length * 0.2)]);
      v.median = Math.max(10, h[Math.floor(h.length * 0.5)]);
    }
    const voiced = rms > Math.max(VAD_MIN_RMS, v.floor * VAD_RATIO);
    v.recent.push(voiced); if (v.recent.length > 50) v.recent.shift();
    return { rms, voiced };
  }

  queuedMs() {
    return this.outQueue.reduce((n, a) => n + a.pcm.length - a.off, 0) / 48;
  }

  onRtp(rtp) {
    this.stats.rtpIn++;
    try {
      const raw = this.opus.decode(rtp.payload);
      const { rms, voiced } = this.localVad(raw);
      const now = performance.now();
      const patient = voiced && (this.speechRef ? rms >= this.speechRef * PATIENT_REL : rms >= this.vad.median * FIRST_TURN_RATIO);
      if (patient) { this.turnVoiced++; this.lastPatientAt = now; }
      this.recentPatient.push(patient); if (this.recentPatient.length > 50) this.recentPatient.shift();
      if (voiced && !this.agentBusy() && this.turnRms.length < 1000) this.turnRms.push(rms);
      // VAD do servidor preso em "falando" (ruído contínuo) mas o paciente já parou: fecha a fala manualmente.
      if (this.serverSpeaking && this.vad.n > 250 && !this.agentBusy() && !this.manualCommitted && this.turnVoiced >= 15 && now - this.speechAt > 2500
        && now - this.lastPatientAt > SILENCE_MS + 400) {
        this.manualCommitted = true; this.log('fim de fala pelo VAD local (servidor não detectou silêncio)'); this.rt.commit();
      }
      if (this.barge) {
        if (patient) this.barge.voiced++;
        if (this.barge.voiced * 20 >= BARGE_MS && this.agentBusy()) {
          this.log(`barge-in confirmado: cortando o agente`);
          this.barge = null; this.cutAgent();
        } else if (performance.now() - this.barge.at > BARGE_WINDOW_MS || !this.agentBusy()) {
          if (this.agentBusy()) { this.stats.bargeIgnored++; this.log('barge-in descartado (fala curta ou ruído)'); }
          this.barge = null;
        }
      }
      const pcm24 = this.down.process(this.agc(raw, rms, voiced));
      if (this.rec && this.clock0) this.rec.in.push([Math.round((performance.now() - this.clock0) / 20), pcm24]);
      this.rt.appendAudio(int16ToB64(pcm24));
    } catch { /* pacote inválido: ignora */ }
  }

  /**
   * Envio pelo relógio real: o pacote N sai em clock0 + N·20 ms com timestamp RTP ts0 + N·960.
   * Se o event loop atrasou, manda os pacotes atrasados de uma vez (o celular reordena pelo timestamp).
   */
  pump() {
    if (this.ended) return;
    const due = Math.floor((performance.now() - this.clock0) / 20);
    const late = due - this.slot;
    if (late > 1) { this.stats.catchUp++; this.stats.maxLateMs = Math.max(this.stats.maxLateMs, late * 20); }
    if (late > MAX_BEHIND_SLOTS) { this.slot = due - 1; this.talking = false; }
    while (this.slot < due && !this.ended) { this.sendSlot(); this.slot++; }
    this.tryReply();
  }

  /** Um pacote de 20 ms do agente (se houver). */
  sendSlot() {
    this.ts = (this.ts0 + this.slot * FRAME_SAMPLES) >>> 0;
    if (Date.now() - this.lastVoiceAt > SILENCE_HANGUP_MS && !this.outQueue.length) return this.end('silêncio');
    if (!this.outQueue.length) {
      // Fila secou no meio de uma resposta ainda chegando = underrun (o próximo trecho volta com pré-buffer).
      if (this.talking && this.rt.responseActive) this.stats.underruns++;
      this.talking = false; this.prebufSince = 0; this.rec?.out.push(SILENCE_24); return;
    }
    if (!this.talking) {
      const now = performance.now();
      // Pré-buffer: começa a fala com ~80 ms acumulados, para a fila não secar logo no início.
      if (!this.prebufSince) this.prebufSince = now;
      const ready = this.queuedMs() >= PREBUFFER_MS || !this.rt.responseActive || now - this.prebufSince > PREBUFFER_MAX_WAIT_MS;
      // Não começa a falar por cima: segura enquanto o paciente fala (no máximo 1 s).
      const patientTalking = this.barge || this.patientSpeaking();
      if (patientTalking && !this.holdSince) this.holdSince = now;
      const hold = patientTalking && now - this.holdSince < HOLD_MAX_MS;
      if (!ready || hold) { this.rec?.out.push(SILENCE_24); return; }
      this.holdSince = 0;
    }
    // Monta 20 ms com o áudio da fila (completa com silêncio no fim de uma fala).
    const frame = new Int16Array(FRAME_SAMPLES);
    let filled = 0;
    while (filled < FRAME_SAMPLES && this.outQueue.length) {
      const head = this.outQueue[0];
      const n = Math.min(FRAME_SAMPLES - filled, head.pcm.length - head.off);
      frame.set(head.pcm.subarray(head.off, head.off + n), filled);
      head.off += n; filled += n;
      this.playingItem = head.itemId;
      this.playedMs[head.itemId] = (this.playedMs[head.itemId] || 0) + n / 48;
      if (head.off >= head.pcm.length) this.outQueue.shift();
    }
    if (this.rec) this.rec.out.push(decimate(frame));
    const header = new RtpHeader({
      payloadType: this.payloadType, sequenceNumber: this.seq, timestamp: this.ts, ssrc: this.ssrc, marker: !this.talking,
    });
    this.seq = (this.seq + 1) & 0xffff;
    this.talking = true; this.prebufSince = 0;
    this.lastVoiceAt = Date.now();
    this.track.writeRtp(new RtpPacket(header, this.opus.encode(frame)));
    this.stats.rtpOut++;
  }

  async end(motivo) {
    if (this.ended) return;
    this.ended = true;
    clearInterval(this.timer); clearTimeout(this.maxTimer); clearTimeout(this.byeTimer);
    try { this.rt?.close(); } catch { /* ok */ }
    try { await this.pc?.close(); } catch { /* ok */ }
    try { this.opus.close(); } catch { /* ok */ }
    const duracao = this.startedAt ? Math.round((Date.now() - this.startedAt) / 1000) : 0;
    const st = this.stats;
    console.log(`[voz ${this.callId}] fim (${motivo}) ${duracao}s rtp in/out ${st.rtpIn}/${st.rtpOut} underruns ${st.underruns} atraso máx ${st.maxLateMs}ms barge-in ${st.barge} (ignorados ${st.bargeIgnored}, concordâncias ${st.fillers}, ruído ${st.noise}) respostas canceladas antes de tocar ${st.preCancel}`);
    this.custo = this.rt?.cost?.resumo(duracao) || null;
    if (this.custo) {
      const c = this.custo;
      console.log(`[voz ${this.callId}] custo OpenAI ${fmtUsd(c.usd)} (${fmtBrl(c.brl)})${c.usd_por_minuto != null ? ` — ${fmtUsd(c.usd_por_minuto)}/min` : ''} em ${c.respostas} respostas; tokens ${JSON.stringify(c.tokens)} transcrição ${JSON.stringify(c.transcricao_tokens)}`);
    }
    const conversationId = await this.save(motivo, duracao).catch(e => { console.error('[voz] erro ao salvar conversa:', e.message); return null; });
    // Custo da ligação entra no teto diário do CRM (crm_custos_ia, somado como gasto de IA).
    if (this.custo) await registrarCustoVoz({ resumo: this.custo, telefone: this.from, conversationId: conversationId || null });
    if (this.rec) this.saveRecording();
    this.onEnd?.(this, motivo);
  }

  saveRecording() {
    try {
      mkdirSync(REC_DIR, { recursive: true });
      const base = new Date().toISOString().replace(/[:.]/g, '-');
      writeFileSync(new URL(`${base}-ligacao.wav`, REC_DIR), wavStereo24(this.rec.in, this.rec.out));
      console.log(`[voz ${this.callId}] gravação de teste salva: ${base}-*.wav`);
    } catch (e) { console.error('[voz] erro ao gravar:', e.message); }
  }

  /** Guarda a transcrição como uma conversa do agente (aparece no painel Agente de IA). → id da conversa */
  async save(motivo, duracao) {
    if (!this.transcript.length && !this.stats.tools.length) return null;
    const { data: conv } = await supabase.from('ai_conversations').insert({
      patient_phone: this.from, status: 'encerrada', context: { canal: 'voz', call_id: this.callId, duracao_s: duracao, motivo_fim: motivo, custo: this.custo },
    }).select('id').single();
    if (!conv) return null;
    const custoTxt = this.custo ? ` — custo ${fmtUsd(this.custo.usd)} (${fmtBrl(this.custo.brl)})` : '';
    const rows = [{ role: 'user', content: `[Ligação de voz pelo WhatsApp — ${duracao}s${custoTxt}]` }, ...this.transcript]
      .map(m => ({ conversation_id: conv.id, role: m.role, content: m.content }));
    for (const r of rows) await supabase.from('ai_messages').insert(r);
    for (const t of this.stats.tools) {
      await supabase.from('ai_audit_log').insert({
        conversation_id: conv.id, patient_phone: this.from, tool_name: t.name, tool_input: t.args, tool_output: t.output,
        success: !t.output?.erro, error_message: t.output?.erro || null,
      });
    }
    return conv.id;
  }
}

const SILENCE_24 = new Int16Array(480);
const decimate = (f) => { const o = new Int16Array(f.length >> 1); for (let i = 0; i < o.length; i++) o[i] = (f[2 * i] + f[2 * i + 1]) >> 1; return o; };
const flat = (chunks) => { const t = chunks.reduce((n, c) => n + c.length, 0); const o = new Int16Array(t); let k = 0; for (const c of chunks) { o.set(c, k); k += c.length; } return o; };
/** Estéreo 24 kHz: canal esquerdo = paciente, direito = agente, os dois no relógio de saída (1 quadro = 20 ms). */
function wavStereo24(inSlots, outChunks) {
  const R = flat(outChunks), L = new Int16Array(inSlots.reduce((n, [s]) => Math.max(n, (s + 1) * 480), R.length));
  for (const [s, pcm] of inSlots) if (s >= 0) L.set(pcm.subarray(0, Math.min(480, L.length - s * 480)), s * 480);
  const n = Math.max(L.length, R.length);
  const data = Buffer.alloc(n * 4);
  for (let i = 0; i < n; i++) { data.writeInt16LE(L[i] || 0, i * 4); data.writeInt16LE(R[i] || 0, i * 4 + 2); }
  const h = Buffer.alloc(44);
  h.write('RIFF', 0); h.writeUInt32LE(36 + data.length, 4); h.write('WAVEfmt ', 8); h.writeUInt32LE(16, 16); h.writeUInt16LE(1, 20);
  h.writeUInt16LE(2, 22); h.writeUInt32LE(24000, 24); h.writeUInt32LE(96000, 28); h.writeUInt16LE(4, 32); h.writeUInt16LE(16, 34);
  h.write('data', 36); h.writeUInt32LE(data.length, 40);
  return Buffer.concat([h, data]);
}

function waitGathering(pc) {
  if (pc.iceGatheringState === 'complete') return Promise.resolve();
  return new Promise((resolve) => {
    const sub = pc.iceGatheringStateChange.subscribe((s) => { if (s === 'complete') { sub.unSubscribe?.(); resolve(); } });
    setTimeout(resolve, 3000);
  });
}
