/**
 * Custo de cada ligação na OpenAI, somado a partir do `usage` que ela devolve:
 *  - response.done (modelo de voz): tokens de texto/áudio de entrada (com a parte em cache) e de saída;
 *  - input_audio_transcription.completed (gpt-4o-transcribe): tokens de áudio/texto ou segundos.
 * A Meta não cobra ligações iniciadas pelo paciente (as únicas que atendemos).
 *
 * Preços em US$ por 1 milhão de tokens. Para mudar sem editar o código:
 *   VOICE_PRICES='{"gpt-realtime-2.1":{"audioIn":32,...}}'  (mescla com a tabela abaixo)
 *   VOICE_USD_BRL=5.50  (câmbio usado só para exibir em reais)
 */
const DEFAULT_PRICES = {
  // https://developers.openai.com/api/docs/models/gpt-realtime-2.1
  'gpt-realtime-2.1': { textIn: 4, textCached: 0.4, textOut: 24, audioIn: 32, audioCached: 0.4, audioOut: 64, imageIn: 5, imageCached: 0.5 },
  // https://developers.openai.com/api/docs/models/gpt-realtime-2.1-mini
  'gpt-realtime-2.1-mini': { textIn: 0.6, textCached: 0.06, textOut: 2.4, audioIn: 10, audioCached: 0.3, audioOut: 20, imageIn: 0.8, imageCached: 0.08 },
  // https://developers.openai.com/api/docs/models/gpt-4o-transcribe (por segundo: US$ 0,006/min)
  'gpt-4o-transcribe': { textIn: 2.5, audioIn: 6, textOut: 10, perSecond: 0.0001 },
};

function loadPrices() {
  let extra = {};
  try { extra = JSON.parse(process.env.VOICE_PRICES || '{}'); } catch { console.warn('[voz] VOICE_PRICES inválido — usando a tabela padrão'); }
  const out = { ...DEFAULT_PRICES };
  for (const [k, v] of Object.entries(extra)) out[k] = { ...(out[k] || {}), ...v };
  return out;
}
const PRICES = loadPrices();
export const USD_BRL = Number(process.env.VOICE_USD_BRL || 5.5);

const M = 1e6;
const n = (v) => Number(v) || 0;

export class CallCost {
  constructor(model, transcribeModel = 'gpt-4o-transcribe') {
    this.model = model;
    this.transcribeModel = transcribeModel;
    this.respostas = 0;
    this.t = { textIn: 0, textCached: 0, audioIn: 0, audioCached: 0, imageIn: 0, imageCached: 0, textOut: 0, audioOut: 0 };
    this.tr = { audioIn: 0, textIn: 0, textOut: 0, segundos: 0 };
    this.semPreco = !PRICES[model];
    if (this.semPreco) console.warn(`[voz] sem preço cadastrado para ${model} — custo do modelo ficará zerado (defina VOICE_PRICES)`);
  }

  /** `response.usage` do evento response.done. */
  addResponse(u) {
    if (!u) return;
    this.respostas++;
    const ind = u.input_token_details || {}, cd = ind.cached_tokens_details || {}, outd = u.output_token_details || {};
    const cText = n(cd.text_tokens), cAudio = n(cd.audio_tokens), cImage = n(cd.image_tokens);
    this.t.textCached += cText; this.t.audioCached += cAudio; this.t.imageCached += cImage;
    this.t.textIn += Math.max(0, n(ind.text_tokens) - cText);
    this.t.audioIn += Math.max(0, n(ind.audio_tokens) - cAudio);
    this.t.imageIn += Math.max(0, n(ind.image_tokens) - cImage);
    this.t.textOut += n(outd.text_tokens);
    this.t.audioOut += n(outd.audio_tokens);
  }

  /** `usage` do evento input_audio_transcription.completed. */
  addTranscription(u) {
    if (!u) return;
    if (u.type === 'duration') { this.tr.segundos += n(u.seconds); return; }
    const d = u.input_token_details || {};
    this.tr.audioIn += n(d.audio_tokens);
    this.tr.textIn += n(d.text_tokens);
    this.tr.textOut += n(u.output_tokens);
  }

  resumo(duracaoS = 0) {
    const p = PRICES[this.model] || {}, q = PRICES[this.transcribeModel] || {};
    const t = this.t;
    const modelo = {
      texto_entrada: t.textIn * n(p.textIn) / M,
      texto_cache: t.textCached * n(p.textCached) / M,
      audio_entrada: t.audioIn * n(p.audioIn) / M,
      audio_cache: t.audioCached * n(p.audioCached) / M,
      imagem: (t.imageIn * n(p.imageIn) + t.imageCached * n(p.imageCached)) / M,
      texto_saida: t.textOut * n(p.textOut) / M,
      audio_saida: t.audioOut * n(p.audioOut) / M,
    };
    const transcricao = (this.tr.audioIn * n(q.audioIn) + this.tr.textIn * n(q.textIn) + this.tr.textOut * n(q.textOut)) / M
      + this.tr.segundos * n(q.perSecond);
    const usd = Object.values(modelo).reduce((a, b) => a + b, 0) + transcricao;
    const r6 = (v) => Math.round(v * 1e6) / 1e6;
    return {
      modelo: this.model,
      respostas: this.respostas,
      tokens: { ...t },
      transcricao_tokens: { ...this.tr },
      usd_por_item: Object.fromEntries([...Object.entries(modelo), ['transcricao', transcricao]].map(([k, v]) => [k, r6(v)])),
      usd: r6(usd),
      brl: Math.round(usd * USD_BRL * 100) / 100,
      usd_por_minuto: duracaoS > 0 ? r6(usd / (duracaoS / 60)) : null,
      cambio: USD_BRL,
      preco_incompleto: this.semPreco || undefined,
    };
  }
}

export const fmtUsd = (v) => `US$ ${v.toFixed(v < 1 ? 3 : 2).replace('.', ',')}`;
export const fmtBrl = (v) => `R$ ${v.toFixed(2).replace('.', ',')}`;
