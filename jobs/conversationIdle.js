import { supabase } from '../services/supabase.js';
import { sendText } from '../services/whatsappApi.js';
import { HUMAN_STATUSES } from '../services/atendimento.js';
import { crmAtivo } from '../services/numeroContext.js';

const IDLE_LIMIT_MS = 5 * 60 * 1000; // mesmo valor de CONVERSATION_IDLE_MS em aiAgent.js
const WARN_BEFORE_MS = 60 * 1000;
const CHECK_EVERY_MS = 30 * 1000;
const LONG_IDLE_MS = 24 * 60 * 60 * 1000; // mesmo valor de REMINDER_CONVERSATION_IDLE_MS em aiAgent.js

const WARN_TEXT = 'Sua conversa será encerrada em 1 minuto por inatividade. Se ainda precisar de ajuda, é só me responder por aqui! 😊';

// id:last_message_at → evita avisar duas vezes a mesma conversa (zera no restart; no máximo repete 1 aviso)
const warned = new Set();

/**
 * Inatividade que encerra a conversa, ou null quando ela não fecha sozinha: conversa com a
 * equipe (aguardando/em atendimento) fica aberta até a atendente encerrar ou devolver.
 * Resposta a lembrete e conversa devolvida pela equipe são "longas" (24 h, sem aviso).
 */
export function idleLimitFor(c) {
  if (HUMAN_STATUSES.includes(c?.atendimento_status)) return null;
  // Conversa do número do CRM também é longa: o paciente responde à campanha horas depois.
  if (c?.context?.reminder || c?.context?.devolvida_em || c?.context?.crm) return LONG_IDLE_MS;
  return IDLE_LIMIT_MS;
}

async function tick() {
  const now = Date.now();
  const warnFrom = new Date(now - IDLE_LIMIT_MS).toISOString();
  const warnTo = new Date(now - (IDLE_LIMIT_MS - WARN_BEFORE_MS)).toISOString();

  const { data: toWarn } = await supabase
    .from('ai_conversations')
    // canal_numero só existe depois da migração do CRM (e só é lido com ele configurado).
    .select(`id, patient_phone, last_message_at, context, atendimento_status${crmAtivo() ? ', canal_numero' : ''}`)
    .eq('status', 'ativa')
    .gt('last_message_at', warnFrom)
    .lte('last_message_at', warnTo);

  for (const c of toWarn || []) {
    // Só as conversas comuns da IA têm o aviso de 1 minuto (lembrete, devolvida e equipe não).
    if (idleLimitFor(c) !== IDLE_LIMIT_MS) continue;
    const key = `${c.id}:${c.last_message_at}`;
    if (warned.has(key)) continue;
    warned.add(key);
    console.log(`[idle] aviso de encerramento → ${c.patient_phone}`);
    try {
      await sendText(c.patient_phone, WARN_TEXT, { numero: c.canal_numero === 'crm' ? 'crm' : 'clinica' });
    } catch (e) {
      console.error('[idle] falha ao enviar aviso:', e.message);
    }
  }

  // Encerramento: poucas conversas ficam 'ativa' ao mesmo tempo, então o limite de cada
  // uma (5 min, 24 h ou nunca) é decidido aqui em JS, com a mesma regra do aviso.
  const { data: idle } = await supabase
    .from('ai_conversations')
    .select('id, last_message_at, context, atendimento_status')
    .eq('status', 'ativa')
    .lte('last_message_at', warnFrom);
  const toClose = (idle || [])
    .filter(c => {
      const limit = idleLimitFor(c);
      return limit !== null && now - new Date(c.last_message_at).getTime() >= limit;
    })
    .map(c => c.id);
  for (let i = 0; i < toClose.length; i += 100) {
    await supabase
      .from('ai_conversations')
      .update({ status: 'encerrada' })
      .in('id', toClose.slice(i, i + 100))
      .eq('status', 'ativa')
      // Se a IA transferiu para a equipe entre a leitura e aqui, não fecha.
      .or('atendimento_status.is.null,atendimento_status.eq.encerrado');
  }

  if (warned.size > 1000) warned.clear();
}

export function initConversationIdleJob() {
  setInterval(() => tick().catch(e => console.error('[idle] erro:', e.message)), CHECK_EVERY_MS);
  console.log('[idle] job de inatividade de conversas iniciado');
}
