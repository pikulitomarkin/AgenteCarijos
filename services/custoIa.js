/**
 * Custo de cada chamada ao modelo de IA (chat e visão, nos dois números, e ligações de voz)
 * → crm_custos_ia.
 * O disparador do CRM usa a soma do dia no teto de gasto (R$ 500/dia = Meta + IA).
 *
 * Nunca atrapalha o atendimento: grava sem esperar (fire-and-forget) e, se a tabela ainda
 * não existir (migração 012 não aplicada), desliga a gravação por 10 minutos em silêncio.
 */
import { supabase } from './supabase.js';
import { numeroAtual } from './numeroContext.js';

// US$ por 1 milhão de tokens. Fallback quando crm_config.precos_ia não existe ou não tem o modelo.
export const PRECOS_PADRAO = { 'gpt-5.5': { in: 5, cache: 0.5, out: 30 } };
export const CAMBIO_PADRAO = 5.5;

let precosCache = { at: 0, precos: null, cambio: CAMBIO_PADRAO };
let desligadoAte = 0;

/** Data de hoje em Brasília (YYYY-MM-DD). */
function hojeBRT(agora = new Date()) {
  return agora.toLocaleDateString('sv-SE', { timeZone: 'America/Sao_Paulo' });
}

async function carregarPrecos() {
  if (Date.now() - precosCache.at < 5 * 60 * 1000 && precosCache.precos) return precosCache;
  let precos = PRECOS_PADRAO;
  let cambio = CAMBIO_PADRAO;
  try {
    const { data } = await supabase.from('crm_config').select('chave, valor').in('chave', ['precos_ia', 'orcamento']);
    for (const r of data || []) {
      if (r.chave === 'precos_ia' && r.valor && typeof r.valor === 'object') {
        precos = { ...PRECOS_PADRAO, ...r.valor };
        if (Number(r.valor.cambio) > 0) cambio = Number(r.valor.cambio);
      }
      if (r.chave === 'orcamento' && Number(r.valor?.cambio) > 0 && cambio === CAMBIO_PADRAO) cambio = Number(r.valor.cambio);
    }
  } catch { /* sem config: usa o padrão */ }
  precosCache = { at: Date.now(), precos, cambio };
  return precosCache;
}

/** Preço do modelo: nome exato, depois o prefixo mais longo cadastrado, senão o gpt-5.5. */
export function precoDoModelo(modelo, precos = PRECOS_PADRAO) {
  const m = String(modelo || '');
  const valido = (p) => p && typeof p === 'object' && Number.isFinite(Number(p.in));
  if (valido(precos[m])) return precos[m];
  const chaves = Object.keys(precos).filter(k => valido(precos[k]) && m.startsWith(k)).sort((a, b) => b.length - a.length);
  if (chaves.length) return precos[chaves[0]];
  return valido(precos['gpt-5.5']) ? precos['gpt-5.5'] : PRECOS_PADRAO['gpt-5.5'];
}

/**
 * Custo de um `usage` da OpenAI (chat.completions). Tokens em cache são cobrados pelo preço
 * de cache e saem dos tokens de entrada normais.
 */
export function calcularCusto(usage, preco, cambio = CAMBIO_PADRAO) {
  const entrada = Number(usage?.prompt_tokens ?? usage?.input_tokens ?? 0);
  const cache = Number(usage?.prompt_tokens_details?.cached_tokens ?? usage?.input_tokens_details?.cached_tokens ?? 0);
  const saida = Number(usage?.completion_tokens ?? usage?.output_tokens ?? 0);
  const usd = ((entrada - cache) * Number(preco.in) + cache * Number(preco.cache ?? preco.in) + saida * Number(preco.out)) / 1e6;
  return {
    tokens_entrada: entrada, tokens_cache: cache, tokens_saida: saida,
    custo_usd: Math.round(usd * 1e6) / 1e6,
    custo_brl: Math.round(usd * cambio * 1e6) / 1e6,
  };
}

/** Insere uma linha em crm_custos_ia; tabela ausente/erro → desliga por 10 min, sem lançar. */
async function gravarLinha(linha) {
  try {
    const { error } = await supabase.from('crm_custos_ia').insert({ data: hojeBRT(), ...linha });
    if (error) {
      desligadoAte = Date.now() + 10 * 60 * 1000;
      console.warn('[custo-ia] não gravou (tabela crm_custos_ia ausente?):', error.message);
    }
  } catch (err) {
    desligadoAte = Date.now() + 10 * 60 * 1000;
    console.warn('[custo-ia] erro ao gravar:', err.message);
  }
}

/** Grava o custo de uma chamada. Não lança erro e não precisa de await. */
export function registrarCustoIa({ usage, modelo, telefone = null, conversationId = null, canal } = {}) {
  if (!usage || Date.now() < desligadoAte) return Promise.resolve();
  const canalNumero = canal || numeroAtual();
  return (async () => {
    try {
      const { precos, cambio } = await carregarPrecos();
      const custo = calcularCusto(usage, precoDoModelo(modelo, precos), cambio);
      await gravarLinha({ telefone, canal_numero: canalNumero, conversation_id: conversationId, modelo, ...custo });
    } catch (err) {
      console.warn('[custo-ia] erro ao calcular:', err.message);
    }
  })();
}

// ── Ligações de voz (voice/call.js) ────────────────────────────────────────────────────

const soma = (...v) => v.reduce((a, b) => a + (Number(b) || 0), 0);

/**
 * Linha de crm_custos_ia a partir do resumo de voice/custo.js (CallCost.resumo()).
 * O custo em US$ é o que a tabela de preços da voz calculou (modelo realtime + transcrição);
 * em R$ usa o mesmo câmbio do teto do CRM (crm_config), para somar com o resto da IA.
 * tokens_entrada inclui os de cache (como no chat); a transcrição entra em entrada/saída.
 */
export function custoDaLigacao(resumo, cambio = CAMBIO_PADRAO) {
  const t = resumo?.tokens || {};
  const tr = resumo?.transcricao_tokens || {};
  const cache = soma(t.textCached, t.audioCached, t.imageCached);
  const usd = Number(resumo?.usd) || 0;
  return {
    modelo: resumo?.modelo || null,
    tokens_entrada: soma(t.textIn, t.audioIn, t.imageIn, cache, tr.audioIn, tr.textIn),
    tokens_cache: cache,
    tokens_saida: soma(t.textOut, t.audioOut, tr.textOut),
    custo_usd: Math.round(usd * 1e6) / 1e6,
    custo_brl: Math.round(usd * cambio * 1e6) / 1e6,
  };
}

/**
 * Grava o custo de uma ligação inteira (chamado no fim da ligação). Ligações só chegam pelo
 * número da clínica (voice/graph.js), então canal padrão 'clinica'. Não lança erro.
 */
export function registrarCustoVoz({ resumo, telefone = null, conversationId = null, canal = 'clinica' } = {}) {
  if (!resumo || Date.now() < desligadoAte) return Promise.resolve();
  return (async () => {
    try {
      const { cambio } = await carregarPrecos();
      await gravarLinha({ telefone, canal_numero: canal, conversation_id: conversationId, ...custoDaLigacao(resumo, cambio) });
    } catch (err) {
      console.warn('[custo-ia] erro ao calcular o custo da ligação:', err.message);
    }
  })();
}

/** Só para os testes. */
export function __resetCustoIa() {
  precosCache = { at: 0, precos: null, cambio: CAMBIO_PADRAO };
  desligadoAte = 0;
}
