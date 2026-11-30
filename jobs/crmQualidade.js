/**
 * Qualidade e limite de mensagens da Meta (a cada hora; só com WABA_PHONE_NUMBER_ID_CRM).
 *
 * Lê (GET, só leitura) quality_rating e whatsapp_business_manager_messaging_limit dos dois
 * números e grava em crm_qualidade (o do CRM por último: o painel mostra a linha mais recente).
 * O limite do número do CRM atualiza crm_config.limite_conta (exceto quando a gestão definiu
 * um valor manual). Qualidade do número do CRM:
 *  - GREEN (ou desconhecida): nada muda (a pausa nunca é desfeita aqui; isso é da gestão);
 *  - YELLOW: pausa as trilhas de crm_config.qualidade_pausa_trilhas (padrão ["C2","C1"]) e
 *    marca os pendentes delas como 'pausado' (motivo 'qualidade amarela'; o disparador devolve
 *    para a fila quando a gestão tirar a trilha da pausa);
 *  - RED: pausa tudo (pausas.global) e registra o motivo em pausas.motivo_global.
 */
import cron from 'node-cron';
import { supabase } from '../services/supabase.js';
import { getNumeroInfo } from '../services/whatsappApi.js';
import { crmAtivo } from '../services/numeroContext.js';
import * as crm from '../services/crm.js';

const CAMPOS = 'quality_rating,whatsapp_business_manager_messaging_limit';

/** "TIER_1K" → 1000, "TIER_250" → 250, "TIER_UNLIMITED" → Infinity, desconhecido → null. */
export function limiteDoTier(tier) {
  const t = String(tier || '').toUpperCase();
  if (!t) return null;
  if (t.includes('UNLIMITED')) return Infinity;
  const m = /TIER_(\d+)(K)?/.exec(t);
  if (!m) return null;
  return Number(m[1]) * (m[2] ? 1000 : 1);
}

export async function rodadaQualidade({ ler = getNumeroInfo } = {}) {
  if (!crmAtivo()) return null;
  const resultado = {};
  for (const numero of ['clinica', 'crm']) {
    try {
      const info = await ler(numero, CAMPOS);
      const quality = info?.quality_rating || null;
      const limite = info?.whatsapp_business_manager_messaging_limit || null;
      resultado[numero] = { quality, limite };
      await supabase.from('crm_qualidade').insert({ quality_rating: quality, messaging_limit: limite, dados: { numero, ...info } });
    } catch (err) {
      console.error(`[crm-qualidade] não leu o número ${numero}:`, err.response?.data?.error?.message || err.message);
    }
  }

  const crmInfo = resultado.crm;
  if (!crmInfo) return resultado;
  const cfg = await crm.carregarConfig();

  // Limite da conta (vale para a WABA inteira; o disparador desconta a cota da clínica).
  const n = limiteDoTier(crmInfo.limite);
  const atual = cfg.limite_conta || {};
  const manual = atual.por_dia != null && atual.origem !== 'meta';
  if (n !== null && !manual) {
    const porDia = Number.isFinite(n) ? n : null;
    if (porDia !== atual.por_dia || atual.tier !== crmInfo.limite) {
      await crm.salvarConfig('limite_conta', { por_dia: porDia, origem: 'meta', tier: crmInfo.limite, em: new Date().toISOString() });
    }
  }

  resultado.acao = await aplicarQualidade(crmInfo.quality, cfg);
  return resultado;
}

/**
 * Decide a pausa pela qualidade (pura; testada). → { acao, pausas (nova ou null se não muda), trilhas }
 * acao: 'nenhuma' | 'trilhas' | 'global'.
 */
export function decidirPausaQualidade(quality, cfg, agora = new Date()) {
  const q = String(quality || '').toUpperCase();
  const pausas = { global: false, trilhas: [], profissionais: [], ...(cfg?.pausas || {}) };
  pausas.trilhas = Array.isArray(pausas.trilhas) ? pausas.trilhas : [];
  if (q === 'RED') {
    // Já pausado com motivo registrado: não mexe. Pausado à mão sem motivo: só acrescenta o motivo.
    if (pausas.global && pausas.motivo_global) return { acao: 'global', pausas: null, trilhas: [] };
    const quando = agora.toLocaleString('pt-BR', { timeZone: 'America/Sao_Paulo', dateStyle: 'short', timeStyle: 'short' });
    return {
      acao: 'global', trilhas: [],
      pausas: { ...pausas, global: true, motivo_global: `Qualidade vermelha (RED) do número do CRM na Meta: pausa automática em ${quando}`, pausado_em: agora.toISOString(), pausado_por: 'qualidade' },
    };
  }
  if (q === 'YELLOW') {
    const trilhas = crm.trilhasPausaQualidade(cfg);
    const faltam = trilhas.filter(t => !pausas.trilhas.includes(t));
    return { acao: 'trilhas', trilhas, pausas: faltam.length ? { ...pausas, trilhas: [...pausas.trilhas, ...faltam] } : null };
  }
  return { acao: 'nenhuma', pausas: null, trilhas: [] };
}

async function aplicarQualidade(quality, cfg) {
  const d = decidirPausaQualidade(quality, cfg);
  if (d.pausas) {
    await crm.salvarConfig('pausas', d.pausas);
    if (d.acao === 'global') console.warn(`[crm-qualidade] ${d.pausas.motivo_global}`);
    else console.warn(`[crm-qualidade] qualidade ${quality}: trilhas pausadas ${d.trilhas.join(', ')}`);
  }
  if (d.acao === 'trilhas' && d.trilhas.length) {
    await supabase.from('crm_disparos').update({ status: 'pausado', motivo_status: crm.MOTIVO_QUALIDADE_AMARELA })
      .in('trilha', d.trilhas).eq('status', 'pendente');
  }
  return d.acao;
}

export function initCrmQualidadeJob() {
  cron.schedule('7 * * * *', () => {
    rodadaQualidade().catch(err => console.error('[crm-qualidade] erro:', err.message));
  }, { timezone: 'America/Sao_Paulo' });
  console.log('[crm-qualidade] verificação de qualidade registrada (a cada hora)');
}
