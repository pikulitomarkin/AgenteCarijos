/**
 * Atendimento humano (aba "Conversas" do site): a IA transfere a conversa para a
 * equipe, fica em silêncio enquanto a conversa está aguardando/em atendimento, e a
 * atendente responde pelo site — o envio passa por aqui porque o token da Meta só
 * existe no agente.
 */
import { supabase } from './supabase.js';
import { sendText } from './whatsappApi.js';
import { phoneVariants } from './phone.js';
import { crmAtivo, numeroAtual, normalizarNumero } from './numeroContext.js';

export const HUMAN_STATUSES = ['aguardando', 'em_atendimento'];
const JANELA_MS = 24 * 60 * 60 * 1000; // Meta: texto livre só até 24 h após a última mensagem do paciente

/** Conversa com a equipe (aguardando ou em atendimento): a IA não responde. */
export function isHumanMode(conversation) {
  return HUMAN_STATUSES.includes(conversation?.atendimento_status);
}

/** A janela de 24 h está aberta? (a partir da última mensagem do paciente) */
export function janelaAberta(ultimaDoPaciente, agora = Date.now()) {
  if (!ultimaDoPaciente) return false;
  return agora - new Date(ultimaDoPaciente).getTime() < JANELA_MS;
}

/**
 * Conversa do telefone que está com a equipe (a mais recente), em qualquer formato do número.
 * Com o CRM ligado, cada número de WhatsApp tem a sua conversa: filtra pelo canal
 * (padrão: o número do processamento atual).
 */
export async function findHumanConversation(patientPhone, canal = null) {
  let q = supabase
    .from('ai_conversations')
    .select('*')
    .in('patient_phone', phoneVariants(patientPhone))
    .in('atendimento_status', HUMAN_STATUSES);
  if (crmAtivo()) q = q.eq('canal_numero', canal || numeroAtual());
  const { data } = await q
    .order('last_message_at', { ascending: false })
    .limit(1)
    .maybeSingle();
  return data || null;
}

function evento(acao, extra = {}) {
  return { acao, por_id: null, por_nome: 'IA', em: new Date().toISOString(), ...extra };
}

/**
 * Ferramenta transferir_atendente. No chat marca a conversa atual; na ligação (voz)
 * não há conversa aberta ainda (a transcrição é gravada só no fim da chamada), então
 * cria uma conversa só para a fila, marcada como vinda de ligação, para a equipe
 * retornar o contato.
 */
export async function transferirAtendente({ motivo, resumo }, { patientPhone, patientName, conversationId, canal }) {
  const agora = new Date().toISOString();
  const campos = {
    atendimento_status: 'aguardando',
    atendimento_motivo: String(motivo || '').trim().slice(0, 300) || 'Pedido de atendimento humano',
    atendimento_resumo: String(resumo || '').trim().slice(0, 600) || null,
    atendimento_canal: canal,
    atendimento_desde: agora,
    atendente_id: null,
    atendente_nome: null,
    assumido_em: null,
    status: 'ativa',
  };

  // Já está com a equipe (ex: paciente pediu de novo): não mexe na fila nem em quem atende.
  const existente = conversationId
    ? (await supabase.from('ai_conversations').select('*').eq('id', conversationId).maybeSingle()).data
    : await findHumanConversation(patientPhone);
  if (existente && isHumanMode(existente)) {
    return { sucesso: true, ja_estava_com_equipe: true, orientacao: 'A conversa já está com a equipe. Diga ao paciente que uma atendente vai responder por aqui.' };
  }

  if (existente) {
    const { error } = await supabase.from('ai_conversations').update({
      ...campos,
      atendimento_eventos: [...(existente.atendimento_eventos || []), evento('transferida', { motivo: campos.atendimento_motivo, canal })],
    }).eq('id', existente.id);
    if (error) return { erro: `Não foi possível transferir: ${error.message}` };
  } else {
    const { error } = await supabase.from('ai_conversations').insert({
      ...campos,
      ...(crmAtivo() ? { canal_numero: numeroAtual() } : {}),
      patient_phone: patientPhone,
      patient_name: patientName || null,
      context: canal === 'voz' ? { canal: 'voz' } : {},
      last_message_at: agora,
      atendimento_eventos: [evento('transferida', { motivo: campos.atendimento_motivo, canal })],
    });
    if (error) return { erro: `Não foi possível transferir: ${error.message}` };
  }

  console.log(`[atendimento] ${patientPhone} transferido para a equipe (${canal}): ${campos.atendimento_motivo}`);
  return canal === 'voz'
    ? { sucesso: true, orientacao: 'Pedido registrado na fila da equipe. A ligação não é transferida: diga que uma atendente vai retornar o contato pelo WhatsApp assim que possível e, se for urgente, que pode ligar para (31) 3222-1000.' }
    : { sucesso: true, orientacao: 'Conversa transferida. Responda ao paciente exatamente: "Vou te passar para uma atendente da nossa equipe, só um instante. 😊". Não faça mais perguntas.' };
}

/** Mensagem do paciente numa conversa com a equipe: só grava, a IA não responde. */
export async function saveSilentPatientMessage(conversation, userText) {
  await supabase.from('ai_messages').insert({
    conversation_id: conversation.id, role: 'user', content: userText, sender_type: 'paciente',
  });
  await supabase.from('ai_conversations').update({ last_message_at: new Date().toISOString() }).eq('id', conversation.id);
}

// Erros comuns da Cloud API traduzidos para a atendente.
const ERROS_META = {
  131047: 'A janela de 24 horas está fechada: o paciente precisa mandar uma mensagem antes.',
  131026: 'Este número não pode receber a mensagem (talvez não tenha WhatsApp).',
  131030: 'Número não autorizado na conta de testes da Meta.',
  131056: 'Muitas mensagens seguidas para este número. Aguarde um pouco e tente de novo.',
  131048: 'Envio limitado pela Meta (qualidade/limite da conta). Tente mais tarde.',
  131031: 'A conta do WhatsApp da clínica está bloqueada para envio.',
  100: 'O WhatsApp recusou o número ou o texto da mensagem.',
  190: 'O token de acesso do WhatsApp expirou. Avise o suporte técnico.',
};

export function mensagemErroMeta(err) {
  const e = err?.response?.data?.error;
  if (!e) return 'Não foi possível falar com o WhatsApp. Tente de novo em instantes.';
  return ERROS_META[e.code] || `O WhatsApp recusou o envio (${e.code}${e.error_data?.details ? `: ${e.error_data.details}` : ''}).`;
}

/**
 * Envio pela atendente (endpoint interno do index.js). Confere a janela de 24 h,
 * envia o texto e grava como role 'assistant' + sender_type 'atendente' — assim a
 * mensagem entra no histórico do modelo se a IA reassumir a conversa.
 */
export async function sendAttendantMessage({ conversation_id, texto, atendente_id, atendente_nome, numero }) {
  const text = String(texto || '').trim();
  if (!conversation_id || !text) return { status: 400, body: { success: false, error: 'Conversa e texto são obrigatórios' } };

  const { data: conv } = await supabase.from('ai_conversations').select('*').eq('id', conversation_id).maybeSingle();
  if (!conv) return { status: 404, body: { success: false, error: 'Conversa não encontrada' } };

  // Número de WhatsApp que envia: o da conversa (fonte da verdade); o `numero` do pedido só
  // vale se a conversa não tiver canal gravado. Sem o CRM configurado, sempre a clínica.
  const canal = crmAtivo() ? normalizarNumero(conv.canal_numero || numero) : 'clinica';
  if (numero === 'crm' && !crmAtivo()) {
    return { status: 400, body: { success: false, error: 'O número do CRM não está configurado no agente.' } };
  }

  // Última mensagem do paciente em qualquer conversa recente do mesmo número (e do mesmo
  // WhatsApp da clínica: a janela de 24 h da Meta é por número).
  let qConvs = supabase.from('ai_conversations').select('id')
    .in('patient_phone', phoneVariants(conv.patient_phone))
    .gte('last_message_at', new Date(Date.now() - 2 * JANELA_MS).toISOString());
  if (crmAtivo()) qConvs = qConvs.eq('canal_numero', canal);
  const { data: convs } = await qConvs;
  const ids = [...new Set([conv.id, ...(convs || []).map(c => c.id)])];
  const { data: ultima } = await supabase.from('ai_messages').select('created_at')
    .in('conversation_id', ids).eq('role', 'user').order('created_at', { ascending: false }).limit(1).maybeSingle();
  if (!janelaAberta(ultima?.created_at)) {
    return { status: 422, body: { success: false, code: 'janela_fechada', error: 'A janela de 24 horas do WhatsApp está fechada para este paciente.' } };
  }

  let enviado;
  try {
    enviado = await sendText(conv.patient_phone, text, { numero: canal });
  } catch (err) {
    return { status: 502, body: { success: false, code: 'meta', error: mensagemErroMeta(err) } };
  }

  const { data: msg, error } = await supabase.from('ai_messages').insert({
    conversation_id: conv.id,
    role: 'assistant',
    content: text,
    sender_type: 'atendente',
    sender_id: atendente_id || null,
    sender_name: atendente_nome || 'Equipe',
    wa_message_id: enviado?.messages?.[0]?.id || null,
    delivery_status: 'enviado',
  }).select('id, conversation_id, role, content, sender_type, sender_name, delivery_status, created_at').single();
  if (error) console.error('[atendimento] mensagem enviada mas não gravada:', error.message);
  await supabase.from('ai_conversations').update({ last_message_at: new Date().toISOString() }).eq('id', conv.id);
  console.log(`[atendimento] ${atendente_nome || 'atendente'} → ${conv.patient_phone}: enviado`);
  return { status: 200, body: { success: true, data: msg || null } };
}

const STATUS_ENTREGA = { sent: 'enviado', delivered: 'entregue', read: 'lido', failed: 'falhou' };
const ORDEM_ENTREGA = { enviado: 1, entregue: 2, lido: 3, falhou: 4 };

/**
 * Status de entrega vindos do webhook (statuses): atualiza só as mensagens enviadas
 * pela equipe (as únicas com wa_message_id). Fora da janela de 24 h, por exemplo, a
 * Meta aceita o envio e só depois avisa a falha por aqui.
 */
export async function updateDeliveryStatuses(statuses) {
  for (const s of statuses || []) {
    const novo = STATUS_ENTREGA[s.status];
    if (!s.id || !novo) continue;
    const { data: msg } = await supabase.from('ai_messages').select('id, delivery_status').eq('wa_message_id', s.id).maybeSingle();
    if (!msg) continue;
    if ((ORDEM_ENTREGA[msg.delivery_status] || 0) >= ORDEM_ENTREGA[novo]) continue; // não volta de "lido" para "entregue"
    const erro = s.errors?.[0];
    await supabase.from('ai_messages').update({
      delivery_status: novo,
      delivery_error: erro ? (ERROS_META[erro.code] || erro.title || erro.message || `erro ${erro.code}`) : null,
    }).eq('id', msg.id);
  }
}
