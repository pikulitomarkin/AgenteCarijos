import WebSocket from 'ws';
import { EventEmitter } from 'events';
import { TOOLS, executeTool } from '../services/aiTools.js';
import { CallCost } from './custo.js';

export const VOICE_MODEL = process.env.OPENAI_VOICE_MODEL || 'gpt-realtime-2.1';
const VOICE = process.env.OPENAI_VOICE || 'marin';
const TRANSCRIPT_WAIT_MS = 1500; // se a transcrição demorar, responde só com o áudio
const SILENCE_MS = Number(process.env.VOICE_SILENCE_MS || 1100);
const VAD_THRESHOLD = Number(process.env.VOICE_VAD_THRESHOLD || 0.5);


// Mesmas ferramentas do chat (formato Realtime) + encerrar a ligação.
const REALTIME_TOOLS = [
  ...TOOLS.map(t => ({ type: 'function', name: t.function.name, description: t.function.description, parameters: t.function.parameters })),
  {
    type: 'function',
    name: 'encerrar_ligacao',
    description: 'Encerra a ligação depois de se despedir do paciente. Chame só quando o assunto terminou ou a pessoa se despediu.',
    parameters: { type: 'object', properties: {}, required: [] },
  },
];

/**
 * Sessão do OpenAI Realtime para uma ligação. Eventos emitidos:
 *  audio(base64 pcm16 24k, itemId) • speechStarted() • speechStopped() • committed() • userText(t) • agentText(t)
 *  tool(name, args, output) • hangup() • error(e) • closed() • responseDone()
 * `replyGate(go(texto?), transcript, itemIds)`, se definido, decide QUANDO pedir a resposta (call.js espera o agente
 * terminar de falar e o paciente ficar quieto).
 */
export class RealtimeSession extends EventEmitter {
  constructor({ instructions, patientPhone }) {
    super();
    this.patientPhone = patientPhone;
    this.cost = new CallCost(VOICE_MODEL); // custo na OpenAI, somado do `usage` de cada resposta/transcrição
    this.pendingCalls = [];
    this.waiting = new Map(); // itemId → transcrição (null = ainda não chegou) das falas sem resposta
    this.ready = new Promise((resolve, reject) => {
      this.ws = new WebSocket(`wss://api.openai.com/v1/realtime?model=${VOICE_MODEL}`, {
        headers: { Authorization: `Bearer ${process.env.OPENAI_API_KEY}` },
      });
      this.ws.on('open', () => {
        this.send({
          type: 'session.update',
          session: {
            type: 'realtime',
            instructions,
            output_modalities: ['audio'],
            audio: {
              input: {
                format: { type: 'audio/pcm', rate: 24000 },
                noise_reduction: { type: 'near_field' },
                // Sem 'prompt' de vocabulário: em trecho de silêncio/ruído o transcritor devolvia o próprio prompt.
                transcription: { model: 'gpt-4o-transcribe', language: 'pt' },
                // server_vad com 1,1 s de silêncio: previsível. O semantic_vad ora esperava 6 s depois de
                // uma resposta curta ("Marcos"), ora cortava no meio de frase com áudio baixo.
                // interrupt_response:false — quem decide cortar o agente é o call.js, que exige fala
                // sustentada no microfone (barulho, TV e "uhum" não interrompem mais).
                turn_detection: {
                  type: 'server_vad', threshold: VAD_THRESHOLD, prefix_padding_ms: 300,
                  silence_duration_ms: SILENCE_MS, create_response: false, interrupt_response: false,
                },
              },
              output: { format: { type: 'audio/pcm', rate: 24000 }, voice: VOICE },
            },
            tools: REALTIME_TOOLS,
            tool_choice: 'auto',
          },
        });
      });
      this.ws.on('message', (raw) => this.onEvent(JSON.parse(raw)));
      this.ws.on('error', (e) => { this.emit('error', e); reject(e); });
      this.ws.on('close', () => this.emit('closed'));
      this.once('session.updated', resolve);
      setTimeout(() => reject(new Error('Realtime: timeout ao abrir sessão')), 10000);
    });
  }

  send(ev) { if (this.ws?.readyState === WebSocket.OPEN) this.ws.send(JSON.stringify(ev)); }
  appendAudio(b64) { this.send({ type: 'input_audio_buffer.append', audio: b64 }); }
  /** Fecha a fala manualmente (o VAD do servidor ficou preso em "falando" por causa de ruído de fundo). */
  commit() { this.send({ type: 'input_audio_buffer.commit' }); }
  /** Faz o agente falar primeiro (saudação ao atender). */
  greet(text) {
    this.createResponse({ instructions: text });
  }
  /** Pede uma resposta; se já houver uma em andamento, espera ela acabar (evita o erro "active response in progress"). */
  createResponse(response) {
    if (this.responseActive) { this.pendingCreate = response || {}; return; }
    this.responseActive = true; this.responseId = null; this.cancelOnCreate = false; // otimista: o response.created chega ~100 ms depois
    this.send(response ? { type: 'response.create', response } : { type: 'response.create' });
  }
  /** Cancela a resposta em andamento (barge-in) e qualquer pedido de resposta que estava na fila. */
  cancel() {
    this.pendingCreate = null;
    if (!this.responseActive) return;
    if (this.responseId) this.send({ type: 'response.cancel' });
    else this.cancelOnCreate = true; // response.create já saiu mas o servidor ainda não criou: cancela quando criar
  }
  truncate(itemId, audioEndMs) {
    if (itemId) this.send({ type: 'conversation.item.truncate', item_id: itemId, content_index: 0, audio_end_ms: Math.max(0, Math.floor(audioEndMs)) });
  }
  close() { clearTimeout(this.replyTimer); try { this.ws?.close(); } catch { /* já fechado */ } }

  async onEvent(ev) {
    switch (ev.type) {
      case 'session.updated': this.emit('session.updated'); break;
      case 'response.created':
        this.responseActive = true; this.responseId = ev.response?.id; this.audioInResponse = false;
        if (this.cancelOnCreate) { this.cancelOnCreate = false; this.send({ type: 'response.cancel' }); break; }
        this.emit('responseCreated'); break;
      case 'response.output_audio.delta': this.audioInResponse = true; this.emit('audio', ev.delta, ev.item_id); break;
      case 'input_audio_buffer.speech_started':
        // Pessoa voltou a falar antes da resposta: junta com a próxima fala em vez de responder pela metade.
        clearTimeout(this.replyTimer); this.holdForNext = this.waiting.size > 0;
        // Garantia: se o próximo commit não vier (ruído contínuo), responde ao que já tinha em 6 s.
        if (this.holdForNext) this.replyTimer = setTimeout(() => { this.holdForNext = false; this.reply(true); }, 6000);
        this.emit('speechStarted'); break;
      case 'input_audio_buffer.speech_stopped': this.emit('speechStopped'); break;
      case 'input_audio_buffer.committed':
        this.emit('committed', ev.item_id);
        // A resposta só é pedida quando a transcrição (gpt-4o-transcribe) chega — ela entende nomes e
        // termos médicos melhor que o áudio puro (ex: "reumatologista" virava "dermatologia").
        // Pode haver mais de uma fala pendente (pausa no meio da frase, ou commit manual + do servidor):
        // espera as transcrições de todas e responde uma vez só.
        this.waiting.set(ev.item_id, null); this.holdForNext = false;
        clearTimeout(this.replyTimer);
        this.replyTimer = setTimeout(() => this.reply(true), TRANSCRIPT_WAIT_MS);
        break;
      case 'conversation.item.input_audio_transcription.completed':
      case 'conversation.item.input_audio_transcription.failed': {
        this.cost.addTranscription(ev.usage);
        const t = ev.transcript?.trim() || '';
        if (t) this.emit('userText', t);
        if (this.waiting.has(ev.item_id)) { this.waiting.set(ev.item_id, t); this.reply(false); }
        break;
      }
      case 'response.output_audio_transcript.done': if (ev.transcript?.trim()) this.emit('agentText', ev.transcript.trim()); break;
      case 'response.function_call_arguments.done': this.pendingCalls.push(ev); break;
      case 'response.done': {
        this.responseActive = false; this.responseId = null;
        this.cost.addResponse(ev.response?.usage);
        const cancelled = ev.response?.status === 'cancelled';
        this.emit('responseDone', ev.response?.status);
        if (this.pendingCreate) { const r = this.pendingCreate; this.pendingCreate = null; this.createResponse(Object.keys(r).length ? r : undefined); }
        await this.runTools(cancelled); break;
      }
      case 'error':
        if (/no active response|Cancellation failed/i.test(ev.error?.message || '')) break; // cancel que chegou depois do fim: inofensivo
        if (this.responseActive && !this.responseId) this.responseActive = false; // o response.create falhou
        this.emit('error', new Error(ev.error?.message || JSON.stringify(ev.error))); break;
      default: break;
    }
  }

  /** Pede a resposta às falas pendentes (`force` = a transcrição demorou: responde com o que tiver). */
  reply(force) {
    if (!this.waiting.size || this.holdForNext) return;
    if (!force && [...this.waiting.values()].some(t => t === null)) return;
    const itemIds = [...this.waiting.keys()];
    const transcript = [...this.waiting.values()].filter(Boolean).join(' ') || null;
    this.waiting.clear();
    clearTimeout(this.replyTimer);
    const go = (text = transcript) => {
      if (text) {
        this.send({
          type: 'conversation.item.create',
          item: { type: 'message', role: 'system', content: [{ type: 'input_text', text: `Transcrição automática da última fala da pessoa (use para entender nomes, especialidades e exames; se divergir do áudio, confirme com ela): "${text}"` }] },
        });
      }
      this.createResponse();
    };
    if (this.replyGate) this.replyGate(go, transcript, itemIds); else go();
  }

  /** Executa as ferramentas pedidas. Se a resposta foi cortada (barge-in), só registra os resultados: quem responde é a próxima fala. */
  async runTools(cancelled = false) {
    const calls = this.pendingCalls.splice(0);
    if (!calls.length) return;
    let hangup = false;
    for (const c of calls) {
      let args = {};
      try { args = JSON.parse(c.arguments || '{}'); } catch { /* segue vazio */ }
      let output;
      if (c.name === 'encerrar_ligacao') { hangup = !cancelled; output = cancelled ? { erro: 'ligação não encerrada: a pessoa voltou a falar' } : { sucesso: true }; }
      else {
        try { output = await executeTool(c.name, args, { patientPhone: this.patientPhone, patientName: null }); }
        catch (e) { output = { erro: 'Erro interno ao consultar o sistema. Peça desculpas e oriente ligar para (31) 3222-1000.' }; console.error('[voz] tool', c.name, e.message); }
      }
      this.emit('tool', c.name, args, output);
      this.send({ type: 'conversation.item.create', item: { type: 'function_call_output', call_id: c.call_id, output: JSON.stringify(output) } });
    }
    if (hangup) { this.emit('hangup', { falou: this.audioInResponse }); return; }
    if (!cancelled) this.createResponse();
  }
}
