import { supabase } from '../services/supabase.js';
import { sendText, reply, downloadMedia } from '../services/whatsappApi.js';
import { transcribeAudio } from '../services/stt.js';
import { buttonHandler } from './buttonHandler.js';
import { textHandler } from './textHandler.js';
import { isAgentEnabled, processAgentMessage, registrarTroca } from '../services/aiAgent.js';
import { phoneVariants } from '../services/phone.js';
import { lerImagem, imagemComoTexto } from '../services/vision.js';
import { findHumanConversation, updateDeliveryStatuses } from '../services/atendimento.js';
import { crmAtivo, canalDoPhoneNumberId, comNumero } from '../services/numeroContext.js';
import { executeTool } from '../services/aiTools.js';
import * as crm from '../services/crm.js';

// ---- Proteção contra loops com outros robôs -------------------------------------
// Outras empresas (convênios, planos) respondem automaticamente a qualquer mensagem
// ("selecione uma das opções", "Seja bem-vindo à ..."), e sem trava o agente e o robô
// do outro lado ficavam trocando mensagens indefinidamente (200+ respostas inúteis).
const AUTO_REPLY_PATTERNS = [
  /selecione uma d[ao]s? op[cç][õo]es/i,
  /seja bem[- ]vind[oa]\(?a?\)? [àa]o?\s/i,
  /nosso hor[áa]rio de atendimento/i,
  /n[úu]meros de whatsapp n[ãa]o aceitam chamadas/i,
  /mensagem autom[áa]tica/i,
  /mensagens enviadas fora desse per[ií]odo/i,
  /digite (a op[cç][ãa]o|o n[úu]mero|\d)\b/i,
  /escolha uma das op[cç][õo]es/i,
  /estamos fora do hor[áa]rio/i,
  /n[ãa]o estamos dispon[íi]veis/i,
  /no momento n[ãa]o (estou|estamos) dispon[íi]ve/i,
  /agradecemos (o seu |seu |a sua |sua )?(contato|mensagem)/i,
  /seja muito bem[- ]vind[oa]/i,
  /em breve (retornaremos|retorno o atendimento|daremos continuidade)/i,
  /responderemos (assim que|o mais breve)/i,
  /assim que (poss[íi]vel|puder) (entrarei|retornarei|responderei)/i,
];
const MUTE_AFTER_AUTO_REPLY_MS = 6 * 60 * 60 * 1000;
const RATE_WINDOW_MS = 10 * 60 * 1000;
const RATE_MAX_MESSAGES = 15;
const REPEAT_WINDOW_MS = 30 * 60 * 1000;
const mutedUntil = new Map();   // telefone -> timestamp até o qual não respondemos
const recentInbound = new Map(); // telefone -> [{ at, text }]

function shouldIgnoreInbound(phone, text) {
  const now = Date.now();
  if ((mutedUntil.get(phone) || 0) > now) return 'silenciado (robô detectado)';

  // NFKC: robôs usam letras "estilizadas" (𝐍𝐨 𝐦𝐨𝐦𝐞𝐧𝐭𝐨...) que só batem com o padrão normalizadas.
  const plain = text.normalize('NFKC');
  if (AUTO_REPLY_PATTERNS.some(re => re.test(plain))) {
    mutedUntil.set(phone, now + MUTE_AFTER_AUTO_REPLY_MS);
    return 'resposta automática de outro robô';
  }

  const history = (recentInbound.get(phone) || []).filter(m => now - m.at < RATE_WINDOW_MS * 3);
  const norm = text.trim().toLowerCase().replace(/\s+/g, ' ');
  const repeated = norm.length > 15 && history.some(m => m.text === norm && now - m.at < REPEAT_WINDOW_MS);
  const burst = history.filter(m => now - m.at < RATE_WINDOW_MS).length >= RATE_MAX_MESSAGES;
  history.push({ at: now, text: norm });
  recentInbound.set(phone, history.slice(-40));

  if (repeated) return 'mensagem idêntica repetida';
  if (burst) return 'excesso de mensagens em poucos minutos';
  return null;
}


// Limite de tamanho para processar áudio recebido (proxy de duração/custo).
// ~2MB cobre confortavelmente notas de voz de até 5-8min em ogg/opus.
const MAX_AUDIO_BYTES = 2 * 1024 * 1024;
// Fotos de celular passam fácil de 2MB; 8MB cobre qualquer foto/print de WhatsApp.
const MAX_IMAGE_BYTES = 8 * 1024 * 1024;

/**
 * Handler principal do webhook da Meta WABA Cloud API.
 *
 * GET  /webhook/waba  → verificação de assinatura (hub.challenge)
 * POST /webhook/waba  → mensagens recebidas dos pacientes (texto, botão ou áudio)
 *
 * Payload Meta (POST):
 * {
 *   "object": "whatsapp_business_account",
 *   "entry": [{
 *     "changes": [{
 *       "value": {
 *         "contacts": [{ "profile": { "name": "..." }, "wa_id": "55..." }],
 *         "messages": [{
 *           "from": "55...",
 *           "type": "text" | "interactive" | "button" | "audio",
 *           "text": { "body": "..." },
 *           "interactive": { "type": "button_reply", "button_reply": { "id": "CONFIRMAR" } },
 *           "button": { "payload": "...", "text": "Confirmar" },
 *           "audio": { "id": "media-id", "mime_type": "audio/ogg; codecs=opus" }
 *         }]
 *       }
 *     }]
 *   }]
 * }
 */
export async function webhookHandler(req, res) {
  // Responder IMEDIATAMENTE — Meta exige 200 em < 5s
  res.status(200).json({ received: true });

  try {
    const body = req.body;

    if (body.object !== 'whatsapp_business_account') {
      console.log('[webhook] Objeto ignorado:', body.object);
      return;
    }

    const changes = body.entry?.[0]?.changes ?? [];

    for (const change of changes) {
      const value = change.value ?? {};
      // Ligações (Calling API): repassa para o serviço de voz (voice/server.js), que roda à parte.
      if (change.field === 'calls' || value.calls) {
        forwardCalls(value);
        continue;
      }
      // Qual número da clínica recebeu ('clinica' | 'crm'). Sem o CRM configurado, sempre 'clinica'.
      const canal = canalDoPhoneNumberId(value.metadata?.phone_number_id);
      // Status de entrega (enviada/entregue/lida/falhou) das mensagens da equipe (aba Conversas).
      if (value.statuses?.length) {
        updateDeliveryStatuses(value.statuses).catch(err => console.error('[webhook] Erro ao gravar status de entrega:', err.message));
        // E dos disparos do CRM (crm_disparos.wa_message_id).
        if (crmAtivo()) crm.atualizarStatusDisparos(value.statuses, { canal }).catch(err => console.error('[webhook] [crm] Erro ao gravar status do disparo:', err.message));
      }
      const messages = value.messages ?? [];
      if (messages.length === 0) continue;

      const contacts = value.contacts ?? [];
      for (const msg of messages) {
        const contact = contacts.find(c => c.wa_id === msg.from);
        // Tudo que for enviado durante o processamento sai pelo número que recebeu.
        await comNumero(canal, () => processMessage(msg, contact?.profile?.name || null, canal));
      }
    }
  } catch (error) {
    console.error('[webhook] Erro geral:', error);
  }
}

const VOICE_URL = process.env.VOICE_SERVICE_URL || 'http://127.0.0.1:3003';
function forwardCalls(value) {
  const evs = (value.calls || []).map(c => `${c.event}:${c.id}`).join(', ');
  console.log(`[webhook] Evento de ligação → serviço de voz (${evs || 'sem calls'})`);
  fetch(`${VOICE_URL}/calls`, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify(value),
    signal: AbortSignal.timeout(5000),
  }).catch(err => console.error('[webhook] Serviço de voz indisponível:', err.message));
}

async function processMessage(msg, contactName, canal = 'clinica') {
  const phone = msg.from;

  if (!phone) {
    console.log('[webhook] Telefone não encontrado no payload');
    return;
  }

  console.log(`[webhook] Mensagem recebida de ${phone} (tipo: ${msg.type}${canal === 'crm' ? ', número do CRM' : ''})`);

  // CRM: resposta a disparo, "SAIR" e botões "Parar mensagens" / "Não sou essa pessoa".
  if (crmAtivo()) {
    try {
      if (await handleCrmInbound(msg, phone, contactName, canal)) return;
    } catch (err) {
      console.error('[webhook] [crm] Erro no tratamento do CRM (segue para o fluxo normal):', err.message);
    }
  }

  // Número do CRM: não há lembretes de consulta por ele — tudo vai para o agente.
  if (canal === 'crm') {
    await processWithAgent(msg, phone, contactName, null, canal);
    return;
  }

  // Lembretes pendentes só valem por alguns dias — passado esse prazo, uma mensagem do
  // paciente é assunto novo e vai para o agente, não uma resposta ao lembrete antigo.
  const sentAfter = new Date(Date.now() - 4 * 24 * 60 * 60 * 1000).toISOString();
  const { data: notifications, error } = await supabase
    .from('whatsapp_notifications')
    .select('*, appointments(*)')
    .in('patient_phone', phoneVariants(phone))
    .in('status', ['enviado', 'aguardando_reagendamento'])
    .gte('sent_at', sentAfter)
    .order('sent_at', { ascending: false })
    .limit(1);

  if (error) {
    console.error('[webhook] Erro ao buscar notificação:', error);
    return;
  }

  let notification = notifications?.[0] || null;

  // Se o paciente está no meio de uma conversa com o agente (últimos 5 min), um "sim" é
  // resposta ao agente, não ao lembrete — texto/áudio vai para o agente. Botões continuam
  // valendo para o lembrete.
  if (notification && msg.type !== 'interactive' && msg.type !== 'button') {
    let qAtiva = supabase
      .from('ai_conversations')
      .select('id')
      .in('patient_phone', phoneVariants(phone))
      .eq('status', 'ativa')
      .gte('last_message_at', new Date(Date.now() - 5 * 60 * 1000).toISOString());
    // Com o CRM ligado, só a conversa do número da clínica conta aqui.
    if (crmAtivo()) qAtiva = qAtiva.eq('canal_numero', 'clinica');
    const { data: activeConv } = await qAtiva
      .limit(1)
      .maybeSingle();
    if (activeConv) notification = null;
    // Conversa com a equipe (aguardando/em atendimento): o texto é para a atendente, não
    // resposta ao lembrete. Os botões do lembrete continuam valendo normalmente.
    else if (await findHumanConversation(phone)) notification = null;
  }

  // Sem notificação pendente: fora do fluxo reativo de confirmação/cancelamento/
  // reagendamento de uma consulta já marcada — passa para o agente autônomo
  // (que também atende parceiros/convênios e marca novas consultas do zero).
  if (!notification) {
    console.log('[webhook] Nenhuma notificação pendente para', phone, '— roteando para o agente de IA');
    await processWithAgent(msg, phone, contactName);
    return;
  }

  console.log(`[webhook] Notificação: ${notification.id} (${notification.status})`);

  // Botão de resposta rápida — não passa por texto/áudio, sempre modo texto.
  // 'interactive'/'button_reply' vem de sendButtons (mensagem livre); 'button'
  // vem de um clique em botão de TEMPLATE aprovado (formato diferente no payload).
  if (msg.type === 'interactive' && msg.interactive?.type === 'button_reply') {
    const buttonId = msg.interactive.button_reply.id;
    console.log(`[webhook] Botão clicado: ${buttonId}`);
    await buttonHandler(notification, buttonId);
    return;
  }
  if (msg.type === 'button' && msg.button) {
    // O payload do botão de template nem sempre reproduz exatamente
    // CONFIRMAR/CANCELAR/REAGENDAR — normaliza pelo texto visível do botão.
    const raw = (msg.button.payload || msg.button.text || '').toUpperCase();
    const buttonId = raw.includes('CONFIRMAR') ? 'CONFIRMAR'
      : raw.includes('CANCELAR') ? 'CANCELAR'
      : raw.includes('REAGENDAR') ? 'REAGENDAR'
      : raw;
    console.log(`[webhook] Botão de template clicado: "${msg.button.text}" → ${buttonId}`);
    await buttonHandler(notification, buttonId);
    return;
  }

  // Resolve o conteúdo da mensagem: texto direto ou transcrição de áudio.
  // replyMode espelha o canal usado pelo paciente na resposta do agente.
  const { text, replyMode } = await resolveTextContent(msg, phone);
  if (!text) return;

  console.log(`[webhook] Texto${replyMode === 'audio' ? ' (transcrito)' : ''}: "${text}"`);

  // Fluxo de reagendamento — escolha de opção (1, 2 ou 3)
  if (notification.status === 'aguardando_reagendamento') {
    await handleRescheduleChoice(phone, notification, text, replyMode);
    return;
  }

  // Texto/áudio em resposta ao lembrete: registra no lembrete e segue para o agente de IA,
  // que tem o lembrete no prompt e as ferramentas de confirmar/remarcar/cancelar.
  const handled = await textHandler(notification, text, replyMode);
  if (handled === false) {
    await processWithAgent(msg, phone, contactName, { text, replyMode });
  }
}

/**
 * Roteia uma mensagem (sem notificação pendente) para o agente autônomo de IA.
 * Se o agente não estiver configurado (sem OPENAI_API_KEY ou desligado via
 * AI_AGENT_ENABLED), a mensagem é apenas ignorada — mesmo comportamento de antes.
 */
async function processWithAgent(msg, phone, contactName, resolved = null, canal = 'clinica') {
  if (!isAgentEnabled()) {
    console.log('[webhook] Agente de IA desativado — mensagem ignorada');
    return;
  }

  const { text, replyMode } = resolved || await resolveTextContent(msg, phone);
  if (!text) return;

  let ignoreReason = shouldIgnoreInbound(phone, text);
  // Com a equipe o paciente pode mandar muitas mensagens seguidas (ou repetir "oi?"): só a
  // trava de robôs continua valendo; as de rajada/repetição são para proteger a IA.
  if (ignoreReason && /^(mensagem idêntica|excesso de mensagens)/.test(ignoreReason) && await findHumanConversation(phone, canal)) {
    ignoreReason = null;
  }
  if (ignoreReason) {
    console.log(`[webhook] [agente] Mensagem de ${phone} ignorada: ${ignoreReason}`);
    return;
  }

  console.log(`[webhook] [agente] Texto${replyMode === 'audio' ? ' (transcrito)' : ''}: "${text}"`);

  try {
    const answer = await processAgentMessage({ patientPhone: phone, patientName: contactName, userText: text, canal });
    if (answer) await reply(phone, answer, replyMode);
  } catch (err) {
    console.error('[webhook] [agente] Erro:', err);
    await reply(phone, 'Desculpe, tive um problema para processar sua mensagem. Por favor, entre em contato com a clínica: (31) 3222-1000.', replyMode);
  }
}

/**
 * Resolve o conteúdo textual de uma mensagem (texto direto ou áudio transcrito).
 * Mensagens de tipo não suportado retornam { text: null }.
 */
async function resolveTextContent(msg, phone) {
  if (msg.type === 'text') {
    return { text: msg.text?.body ?? null, replyMode: 'text' };
  }
  // Com o CRM ligado, botões dos templates de campanha ("Quero agendar", "Outro dia", "Me liguem",
  // "Remarcar"...) viram mensagem normal para o agente. Sem o CRM, segue como antes (ignorado).
  if (crmAtivo() && (msg.type === 'button' || msg.type === 'interactive')) {
    const t = crm.textoDoBotao(msg);
    if (t) return { text: t, replyMode: 'text' };
  }
  if (msg.type === 'audio' && msg.audio?.id) {
    const text = await transcribeIncomingAudio(msg.audio.id, phone);
    return { text, replyMode: 'audio' };
  }
  // Foto (pedido médico, print da consulta, carteirinha) ou PDF/imagem enviado como documento.
  const media = msg.type === 'image' ? msg.image
    : msg.type === 'document' && /^image\//.test(msg.document?.mime_type || '') ? msg.document
    : null;
  if (media?.id) {
    const text = await describeIncomingImage(media, phone);
    return { text, replyMode: 'text' };
  }
  if (msg.type === 'document') {
    // PDF etc.: ainda não lemos — avisa o agente para pedir uma foto/print.
    const nome = msg.document?.filename ? ` ("${msg.document.filename}")` : '';
    return { text: `[O paciente enviou um arquivo${nome} que não é imagem e não pôde ser lido. Peça, com educação, que envie uma FOTO ou print do documento.]`, replyMode: 'text' };
  }
  console.log('[webhook] Tipo de mensagem não suportado:', msg.type);
  return { text: null, replyMode: 'text' };
}

/**
 * Baixa e lê uma imagem recebida (visão do modelo). Em falha, devolve um texto
 * para o agente pedir que o paciente digite as informações.
 */
async function describeIncomingImage(media, phone) {
  const legenda = media.caption || '';
  try {
    const buffer = await downloadMedia(media.id);
    if (buffer.length > MAX_IMAGE_BYTES) {
      return `[O paciente enviou uma imagem muito grande que não pôde ser lida${legenda ? ` (legenda: "${legenda}")` : ''}. Peça um print menor ou que digite as informações.]`;
    }
    const info = await lerImagem(buffer, media.mime_type || 'image/jpeg', legenda, { telefone: phone });
    console.log(`[webhook] Imagem de ${phone} lida: tipo=${info.tipo} exames=${(info.exames || []).length}`);
    return imagemComoTexto(info, legenda);
  } catch (error) {
    console.error('[webhook] Erro ao ler imagem:', error.message);
    return `[O paciente enviou uma imagem que não consegui ler${legenda ? ` (legenda: "${legenda}")` : ''}. Peça, com educação, que digite o que está escrito ou mande outra foto mais nítida.]`;
  }
}

/**
 * Baixa e transcreve uma nota de voz recebida. Em qualquer falha (áudio
 * grande demais, erro de download, transcrição vazia) avisa o paciente
 * em texto e retorna null para o chamador abortar o processamento.
 */
async function transcribeIncomingAudio(mediaId, phone) {
  try {
    const buffer = await downloadMedia(mediaId);

    if (buffer.length > MAX_AUDIO_BYTES) {
      console.log(`[webhook] Áudio muito longo (${buffer.length} bytes)`);
      await sendText(phone, 'Seu áudio é muito longo para eu processar. Pode responder por texto ou usar os botões da mensagem anterior?');
      return null;
    }

    const text = await transcribeAudio(buffer);

    if (!text) {
      await sendText(phone, 'Não consegui entender o áudio. Pode tentar novamente ou responder por texto?');
      return null;
    }

    return text;
  } catch (error) {
    console.error('[webhook] Erro ao transcrever áudio:', error.message);
    await sendText(phone, 'Tive um problema para processar seu áudio. Pode responder por texto ou usar os botões?');
    return null;
  }
}

/**
 * Processa a escolha do paciente (1, 2 ou 3) durante o fluxo de reagendamento.
 */
async function handleRescheduleChoice(phone, notification, text, replyMode) {
  const choice = parseInt(text.trim());
  if (![1, 2, 3].includes(choice)) {
    await reply(phone, '❌ Opção inválida. Por favor, escolha 1, 2 ou 3.', replyMode);
    return;
  }

  try {
    const options = JSON.parse(notification.patient_response || '[]');
    const chosen = options[choice - 1];

    if (!chosen) {
      await reply(phone, '❌ Opção inválida. Por favor, escolha 1, 2 ou 3.', replyMode);
      return;
    }

    const originalAppt = notification.appointments;

    const { data: newAppt, error: insertError } = await supabase
      .from('appointments')
      .insert({
        patient_name:      originalAppt.patient_name,
        patient_phone:     originalAppt.patient_phone,
        patient_cpf:       originalAppt.patient_cpf,
        doctor_id:         chosen.doctor_id,
        doctor_name:       chosen.doctor_name,
        specialty:         originalAppt.specialty,
        patient_insurance: originalAppt.patient_insurance,
        date:              chosen.date,
        time:              chosen.time + ':00',
        status:            'agendado',
        source:            'whatsapp',
        created_by_name:   'WhatsApp IA'
      })
      .select()
      .single();

    if (insertError) throw insertError;

    await supabase
      .from('appointments')
      .update({ status: 'cancelado', updated_at: new Date().toISOString() })
      .eq('id', originalAppt.id);

    await supabase
      .from('whatsapp_notifications')
      .update({ status: 'reagendado' })
      .eq('id', notification.id);

    const [year, month, day] = chosen.date.split('-');
    const [hour, minute] = chosen.time.split(':');

    await reply(
      phone,
      `✅ Reagendamento confirmado!\n\n🩺 Médico: ${chosen.doctor_name}\n📅 Data: ${day}/${month}/${year}\n🕐 Horário: ${hour}:${minute}\n📍 Rua dos Carijós, 141 - 6º Andar, Centro - BH\n\nAguardamos você!`,
      replyMode
    );

    console.log(`[webhook] Reagendamento concluído: ${newAppt.id}`);
  } catch (err) {
    console.error('[webhook] Erro ao reagendar:', err);
    await reply(phone, '❌ Erro ao processar reagendamento. Entre em contato com a clínica.', replyMode);
  }
}

/**
 * CRM (só com WABA_PHONE_NUMBER_ID_CRM): registra a resposta a um disparo e trata o descadastro.
 * Devolve true quando a mensagem já foi resolvida aqui (não segue para lembrete/agente).
 */
async function handleCrmInbound(msg, phone, contactName, canal) {
  await crm.registrarResposta(phone);

  const botao = crm.classificarBotao(msg);
  const sair = msg.type === 'text' && crm.ehSair(msg.text?.body);
  if (!botao && !sair) return false;

  const userText = sair ? msg.text.body : crm.textoDoBotao(msg) || 'Parar mensagens';
  let answer;
  if (botao === 'numero_errado') {
    await crm.registrarOptOut(phone, 'numero_errado', `Botão "Não sou essa pessoa" (${canal})`);
    // Mesmo fluxo da ferramenta do agente: marca lembretes/consultas recentes para revisão do cadastro.
    await executeTool('registrar_numero_errado', { observacao: 'botão "Não sou essa pessoa" da campanha' }, { patientPhone: phone, patientName: contactName });
    answer = crm.RESPOSTA_NUMERO_ERRADO;
  } else {
    await crm.registrarOptOut(phone, sair ? 'sair' : 'botao');
    answer = crm.RESPOSTA_OPT_OUT;
  }
  console.log(`[webhook] [crm] ${phone}: ${botao === 'numero_errado' ? 'número errado' : 'opt-out'} (${canal})`);
  await sendText(phone, answer);
  try {
    await registrarTroca({ patientPhone: phone, patientName: contactName, userText, answer, canal });
  } catch (err) {
    console.error('[webhook] [crm] Não gravou a troca na conversa:', err.message);
  }
  return true;
}

// Exposto só para a bateria de testes (tests/).
export const __test = { shouldIgnoreInbound };
