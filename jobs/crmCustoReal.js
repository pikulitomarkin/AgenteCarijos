/**
 * Custo real da Meta (1x por dia; só com WABA_PHONE_NUMBER_ID_CRM e WABA_ID).
 *
 * Lê (GET, só leitura) o pricing_analytics da conta do WhatsApp Business
 *   GET /{WABA_ID}?fields=currency,pricing_analytics.start(..).end(..).granularity(DAILY)
 *                         .dimensions(["PRICING_CATEGORY","PRICING_TYPE"])
 * dos últimos 7 dias completos (Brasília) e grava o resumo em crm_config.custo_real
 * ({ preco_medio_brl, estimado_brl, diferenca_pct, periodo: { de, ate }, mensagens, atualizado_em },
 * nomes lidos pelo card do painel, mais detalhes): volume e custo por categoria (MARKETING, UTILITY...), preço médio real por mensagem
 * de marketing (só as cobradas: pricing_type REGULAR) em R$ e a diferença para
 * crm_config.orcamento.preco_marketing_brl. Diferença acima de 10% → aviso (log e campo
 * `aviso`); o preço configurado NUNCA é alterado aqui (a gestão decide).
 *
 * Não grava em crm_qualidade: o painel mostra a linha mais recente daquela tabela como a
 * qualidade do número, e uma linha de custo apagaria essa informação.
 */
import cron from 'node-cron';
import { getWabaInfo } from '../services/whatsappApi.js';
import { crmAtivo } from '../services/numeroContext.js';
import { CAMBIO_PADRAO } from '../services/custoIa.js';
import * as crm from '../services/crm.js';

export const DIAS_ANALISADOS = 7;
export const LIMITE_DIFERENCA = 0.10; // 10%

/** Parâmetro fields do GET (start/end em segundos, UTC). */
export function camposPricing(inicioS, fimS) {
  return `currency,pricing_analytics.start(${inicioS}).end(${fimS}).granularity(DAILY).dimensions(["PRICING_CATEGORY","PRICING_TYPE"])`;
}

/** Janela [início, fim) dos últimos `dias` dias completos em Brasília, em segundos. */
export function janelaDias(agora = new Date(), dias = DIAS_ANALISADOS) {
  const hoje = crm.agoraBRT(agora).data;
  const inicio = crm.somarDias(hoje, -dias);
  return {
    de: inicio,
    ate: crm.somarDias(hoje, -1),
    inicioS: Math.floor(new Date(crm.inicioDoDiaISO(inicio)).getTime() / 1000),
    fimS: Math.floor(new Date(crm.inicioDoDiaISO(hoje)).getTime() / 1000),
  };
}

/** Câmbio do CRM: crm_config.precos_ia.cambio ou orcamento.cambio (padrão 5,5). */
function cambioDe(cfg) {
  const c = Number(cfg?.precos_ia?.cambio) || Number(cfg?.orcamento?.cambio);
  return c > 0 ? c : CAMBIO_PADRAO;
}

const r2 = (v) => Math.round(v * 100) / 100;
const r4 = (v) => Math.round(v * 10000) / 10000;

/**
 * Resumo puro da resposta da Meta (testado). → objeto gravado em crm_config.custo_real.
 * Custo em USD é convertido pelo câmbio do CRM; em BRL, direto; outra moeda: só registra.
 */
export function resumirPricing(resposta, cfg, { agora = new Date(), janela } = {}) {
  const moeda = String(resposta?.currency || 'USD').toUpperCase();
  const cambio = cambioDe(cfg);
  const fator = moeda === 'BRL' ? 1 : moeda === 'USD' ? cambio : null;
  const pontos = (resposta?.pricing_analytics?.data || []).flatMap(d => d?.data_points || []);

  const porCategoria = {};
  const porDia = new Map();
  for (const p of pontos) {
    const cat = String(p.pricing_category || 'DESCONHECIDA').toUpperCase();
    const tipo = String(p.pricing_type || 'REGULAR').toUpperCase();
    const volume = Number(p.volume) || 0;
    const custo = Number(p.cost) || 0;
    const c = porCategoria[cat] || (porCategoria[cat] = { volume: 0, volume_cobrado: 0, custo: 0 });
    c.volume += volume;
    c.custo += custo;
    if (tipo === 'REGULAR') c.volume_cobrado += volume;
    if (p.start) {
      const data = crm.agoraBRT(new Date(Number(p.start) * 1000)).data;
      const dia = porDia.get(data) || porDia.set(data, { data, marketing_volume: 0, marketing_custo: 0, custo_total: 0 }).get(data);
      dia.custo_total += custo;
      if (cat === 'MARKETING' && tipo === 'REGULAR') { dia.marketing_volume += volume; dia.marketing_custo += custo; }
    }
  }
  for (const c of Object.values(porCategoria)) {
    c.custo = r4(c.custo);
    c.custo_brl = fator ? r2(c.custo * fator) : null;
    c.preco_medio = c.volume_cobrado ? r4(c.custo / c.volume_cobrado) : null;
    c.preco_medio_brl = c.volume_cobrado && fator ? r4((c.custo / c.volume_cobrado) * fator) : null;
  }

  const mkt = porCategoria.MARKETING;
  const precoReal = mkt?.preco_medio_brl ?? null;
  const precoConfig = Number(cfg?.orcamento?.preco_marketing_brl) || null;
  const diferenca = precoReal != null && precoConfig ? (precoReal - precoConfig) / precoConfig : null;
  let aviso = null;
  if (diferenca != null && Math.abs(diferenca) > LIMITE_DIFERENCA) {
    const pct = `${diferenca > 0 ? '+' : ''}${(diferenca * 100).toFixed(1).replace('.', ',')}%`;
    aviso = `Preço médio real da Meta por mensagem de marketing (R$ ${precoReal.toFixed(3).replace('.', ',')}) difere ${pct} do configurado no orçamento (R$ ${precoConfig.toFixed(3).replace('.', ',')}). Confira no WhatsApp Manager (Faturamento) e ajuste orcamento.preco_marketing_brl se for o caso; nada foi alterado automaticamente.`;
  }
  if (!fator && mkt?.volume_cobrado) aviso = `Moeda da conta (${moeda}) sem conversão para R$: compare manualmente.`;

  return {
    // Campos lidos pelo card do painel (Parte F) — nomes fixos:
    preco_medio_brl: precoReal,
    estimado_brl: precoConfig,
    diferenca_pct: diferenca == null ? null : Math.round(diferenca * 1000) / 10,
    periodo: janela ? { de: janela.de, ate: janela.ate } : null,
    mensagens: mkt?.volume_cobrado || 0,
    atualizado_em: agora.toISOString(),
    // Detalhes extras:
    moeda,
    cambio: moeda === 'USD' ? cambio : null,
    por_categoria: porCategoria,
    por_dia: [...porDia.values()].sort((a, b) => a.data.localeCompare(b.data)).map(d => ({
      data: d.data, marketing_volume: d.marketing_volume,
      marketing_custo_brl: fator ? r2(d.marketing_custo * fator) : null,
      custo_total_brl: fator ? r2(d.custo_total * fator) : null,
    })),
    mensagens_marketing_cobradas: mkt?.volume_cobrado || 0,
    custo_total_brl: fator ? r2(Object.values(porCategoria).reduce((s, c) => s + c.custo, 0) * fator) : null,
    preco_marketing_real_brl: precoReal,
    preco_marketing_config_brl: precoConfig,
    aviso,
    lido_em: agora.toISOString(),
  };
}

/** Uma leitura. deps (testes): ler(fields) simula a Graph API; agora. */
export async function rodadaCustoReal({ ler = getWabaInfo, agora = new Date() } = {}) {
  if (!crmAtivo()) return null;
  if (!String(process.env.WABA_ID || '').trim()) {
    console.warn('[crm-custo-real] WABA_ID não definido: custo real da Meta não será lido');
    return null;
  }
  const janela = janelaDias(agora);
  let resposta;
  try {
    resposta = await ler(camposPricing(janela.inicioS, janela.fimS));
  } catch (err) {
    console.error('[crm-custo-real] não leu o pricing_analytics da Meta:', err.response?.data?.error?.message || err.message);
    return null;
  }
  const cfg = await crm.carregarConfig();
  const resumo = resumirPricing(resposta, cfg, { agora, janela });
  await crm.salvarConfig('custo_real', resumo);
  if (resumo.aviso) console.warn(`[crm-custo-real] AVISO: ${resumo.aviso}`);
  else console.log(`[crm-custo-real] ${resumo.mensagens_marketing_cobradas} mensagens de marketing cobradas em ${janela.de}..${janela.ate}; preço médio R$ ${resumo.preco_marketing_real_brl ?? '-'} (configurado R$ ${resumo.preco_marketing_config_brl ?? '-'})`);
  return resumo;
}

export function initCrmCustoRealJob() {
  // 07:40 em Brasília: o dia anterior já fechou na Meta.
  cron.schedule('40 7 * * *', () => {
    rodadaCustoReal().catch(err => console.error('[crm-custo-real] erro:', err.message));
  }, { timezone: 'America/Sao_Paulo' });
  console.log('[crm-custo-real] leitura diária do custo real da Meta registrada (07:40)');
}
