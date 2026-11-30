import express from 'express';
import 'dotenv/config';
import { timingSafeEqual } from 'node:crypto';
import { webhookHandler } from './handlers/webhookHandler.js';
import { sendImmediateNotification } from './jobs/sendImmediate.js';
import { initSend3DaysBeforeJob } from './jobs/send3DaysBefore.js';
import { initSend24hBeforeJob } from './jobs/send24hBefore.js';
import { initConversationIdleJob } from './jobs/conversationIdle.js';
import { sendAttendantMessage } from './services/atendimento.js';
import { sendTemplate, dryRun, enviosRegistradosDryRun } from './services/whatsappApi.js';
import { crmAtivo } from './services/numeroContext.js';
import { enviarTemplateEquipe } from './services/crm.js';
import { initCrmDispatcherJob } from './jobs/crmDispatcher.js';
import { initCrmFollowupJob } from './jobs/crmFollowup.js';
import { initCrmQualidadeJob } from './jobs/crmQualidade.js';
import { initCrmCustoRealJob } from './jobs/crmCustoReal.js';

const app = express();
const PORT = process.env.PORT || 3002;

app.use(express.json());

// Health check
app.get('/health', (req, res) => {
  res.json({ status: 'ok', ts: new Date() });
});

// ── Webhook Meta WABA ────────────────────────────────────────────────────────

// GET → verificação de assinatura pelo Meta (hub.challenge)
app.get('/webhook/waba', (req, res) => {
  const mode      = req.query['hub.mode'];
  const token     = req.query['hub.verify_token'];
  const challenge = req.query['hub.challenge'];

  if (mode === 'subscribe' && token === process.env.WABA_VERIFY_TOKEN) {
    console.log('[webhook] Verificação Meta aceita');
    return res.status(200).send(challenge);
  }

  console.warn('[webhook] Verificação Meta falhou — token incorreto');
  return res.sendStatus(403);
});

// POST → mensagens recebidas dos pacientes
app.post('/webhook/waba', webhookHandler);

// ── Notificação imediata (chamada pelo agendamento-carijos ao criar consulta) ─

app.post('/notify/immediate', async (req, res) => {
  try {
    const { appointment_id } = req.body;

    if (!appointment_id) {
      return res.status(400).json({ success: false, error: 'appointment_id is required' });
    }

    await sendImmediateNotification(appointment_id);
    res.json({ success: true });
  } catch (error) {
    console.error('[IMMEDIATE] Error:', error);
    res.status(500).json({ success: false, error: error.message });
  }
});

// ── Atendimento humano (aba Conversas do site) ──────────────────────────────
// Só para o servidor do site, na mesma máquina: exige conexão local, sem cabeçalho de
// proxy (o nginx só repassa /webhook e /notify) e o segredo compartilhado INTERNAL_API_SECRET.

function isInternalRequest(req) {
  const addr = req.socket.remoteAddress || '';
  const local = addr === '127.0.0.1' || addr === '::1' || addr === '::ffff:127.0.0.1';
  if (!local || req.get('x-forwarded-for') || req.get('x-real-ip')) return false;
  const secret = process.env.INTERNAL_API_SECRET || '';
  const got = req.get('x-internal-secret') || '';
  if (secret.length < 16 || got.length !== secret.length) return false;
  return timingSafeEqual(Buffer.from(got), Buffer.from(secret));
}

app.post('/internal/atendimento/enviar', async (req, res) => {
  if (!isInternalRequest(req)) return res.status(403).json({ success: false, error: 'Acesso negado' });
  try {
    const { status, body } = await sendAttendantMessage(req.body || {});
    res.status(status).json(body);
  } catch (error) {
    console.error('[atendimento] Erro no envio:', error);
    res.status(500).json({ success: false, error: 'Erro interno ao enviar a mensagem' });
  }
});

// Template enviado pela equipe (ex.: crm_retomar_atendimento, fora da janela de 24 h).
// Corpo: { telefone, template_nome, variaveis, numero: 'clinica'|'crm', atendente_id?, atendente_nome? }
app.post('/internal/crm/template', async (req, res) => {
  if (!isInternalRequest(req)) return res.status(403).json({ success: false, error: 'Acesso negado' });
  try {
    const { status, body } = await enviarTemplateEquipe(req.body || {}, { enviar: sendTemplate, crmLigado: crmAtivo() });
    res.status(status).json(body);
  } catch (error) {
    console.error('[crm] Erro no envio de template:', error);
    res.status(500).json({ success: false, error: 'Erro interno ao enviar o template' });
  }
});

// Modo de teste sem envio (WABA_DRY_RUN=1, usado pelo E2E): o que teria sido enviado à Meta.
app.get('/internal/dry-run/envios', (req, res) => {
  if (!isInternalRequest(req)) return res.status(403).json({ success: false, error: 'Acesso negado' });
  if (!dryRun()) return res.status(404).json({ success: false, error: 'Modo de teste (WABA_DRY_RUN) desligado' });
  res.json({ success: true, itens: enviosRegistradosDryRun() });
});

if (dryRun()) console.warn('[waba] WABA_DRY_RUN ligado: NENHUM envio sai para a Meta (ids falsos wamid.DRYRUN.*)');

// ── Cron jobs ────────────────────────────────────────────────────────────────
// WORKER_JOBS_DISABLED=true na cópia de testes: ela usa o mesmo banco e não pode mandar
// lembretes nem avisos de inatividade para pacientes de verdade.

if (process.env.WORKER_JOBS_DISABLED === 'true') {
  console.log('[jobs] desativados (WORKER_JOBS_DISABLED=true)');
} else {
  initSend3DaysBeforeJob();
  initSend24hBeforeJob();
  initConversationIdleJob();
  // CRM: só com o segundo número configurado (sem ele, nada muda).
  if (crmAtivo()) {
    initCrmDispatcherJob();
    initCrmFollowupJob();
    initCrmQualidadeJob();
    if (process.env.WABA_ID) initCrmCustoRealJob();
    else console.log('[crm-custo-real] desligado (WABA_ID não definido)');
  } else {
    console.log('[crm] desligado (WABA_PHONE_NUMBER_ID_CRM não definido)');
  }
}

// HOST opcional: a cópia de testes escuta só em 127.0.0.1 (produção segue em todas as interfaces).
app.listen(PORT, process.env.HOST || undefined, () => {
  console.log(`WhatsApp Worker (WABA) rodando na porta ${PORT}${process.env.HOST ? ` (${process.env.HOST})` : ''}`);
  console.log(`Health: http://localhost:${PORT}/health`);
  console.log(`Webhook: http://localhost:${PORT}/webhook/waba`);
  console.log(`Notify:  http://localhost:${PORT}/notify/immediate`);
});
