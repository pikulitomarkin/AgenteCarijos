import axios from 'axios';
import FormData from 'form-data';
import { randomBytes } from 'node:crypto';
import 'dotenv/config';
import { synthesizeSpeech } from './tts.js';
import { toWaPhone } from './phone.js';
import { numeroAtual, phoneNumberIdDe } from './numeroContext.js';

const GRAPH_URL = 'https://graph.facebook.com/v21.0';

// Lidos a cada chamada (e não na carga do módulo): os testes e o número do CRM dependem disso.
function token() {
  return process.env.WABA_TOKEN;
}

/**
 * phone_number_id que envia a mensagem: o { numero } explícito (jobs, API interna) ou o
 * número do processamento atual (webhook → numeroContext). Padrão: número da clínica.
 */
function phoneNumberId(opts = {}) {
  return phoneNumberIdDe(opts.numero || numeroAtual());
}

function headers(extra = {}) {
  return { Authorization: `Bearer ${token()}`, 'Content-Type': 'application/json', ...extra };
}

// ── Modo de teste sem envio (WABA_DRY_RUN=1) ─────────────────────────────────────────
// Usado pelo E2E: todo envio (texto, template, botões, áudio, documento e upload de mídia)
// é só registrado (log + memória) e devolve um id falso `wamid.DRYRUN.<aleatório>`, no mesmo
// formato da resposta da Meta. Nada sai para a Graph API. Leituras (GET) não são afetadas.

/** WABA_DRY_RUN=1 (ou true): nenhum envio sai para a Meta. Lido a cada chamada. */
export function dryRun() {
  return ['1', 'true', 'sim', 'yes'].includes(String(process.env.WABA_DRY_RUN || '').trim().toLowerCase());
}

const DRY_RUN_MAX = 500;
const enviosDryRun = [];

export function idFalsoDryRun(prefixo = 'wamid.DRYRUN') {
  return `${prefixo}.${randomBytes(12).toString('hex')}`;
}

function registrarDryRun(tipo, info) {
  const registro = { em: new Date().toISOString(), tipo, ...info };
  enviosDryRun.push(registro);
  if (enviosDryRun.length > DRY_RUN_MAX) enviosDryRun.splice(0, enviosDryRun.length - DRY_RUN_MAX);
  return registro;
}

/** Envios registrados em modo de teste (mais recentes no fim). Para o E2E e os testes. */
export function enviosRegistradosDryRun() {
  return enviosDryRun.map(e => ({ ...e }));
}

export function limparEnviosDryRun() {
  enviosDryRun.length = 0;
}

/** Resumo curto do conteúdo, para o log (sem despejar a mensagem inteira). */
function resumoDoPayload(payload) {
  if (payload.type === 'template') return `template ${payload.template?.name}`;
  if (payload.type === 'text') return `texto "${String(payload.text?.body || '').slice(0, 60)}${String(payload.text?.body || '').length > 60 ? '…' : ''}"`;
  if (payload.type === 'interactive') return 'botões';
  if (payload.type === 'document') return `documento ${payload.document?.filename || ''}`.trim();
  return payload.type;
}

async function postMessage(payload, opts) {
  const pnid = phoneNumberId(opts); // valida o número mesmo no modo de teste (pedir 'crm' sem o número é erro)
  if (dryRun()) {
    const id = idFalsoDryRun();
    const numero = opts?.numero || numeroAtual();
    registrarDryRun('mensagem', { id, numero, phone_number_id: pnid, to: payload.to, payload: structuredClone(payload) });
    console.log(`[waba] [DRY-RUN] ${resumoDoPayload(payload)} → ${payload.to} pelo número ${numero}: NÃO enviado à Meta (id=${id})`);
    return { messaging_product: 'whatsapp', contacts: [{ input: payload.to, wa_id: payload.to }], messages: [{ id }], dry_run: true };
  }
  const { data } = await axios.post(`${GRAPH_URL}/${pnid}/messages`, payload, { headers: headers() });
  return data;
}

async function uploadMedia(buffer, filename, mime, opts) {
  const pnid = phoneNumberId(opts);
  if (dryRun()) {
    const id = idFalsoDryRun('DRYRUN.media');
    registrarDryRun('upload', { id, numero: opts?.numero || numeroAtual(), phone_number_id: pnid, filename, mime, bytes: buffer?.length ?? 0 });
    console.log(`[waba] [DRY-RUN] upload de mídia ${filename} (${buffer?.length ?? 0} bytes): NÃO enviado à Meta (id=${id})`);
    return { id, dry_run: true };
  }
  const form = new FormData();
  form.append('file', buffer, { filename, contentType: mime });
  form.append('messaging_product', 'whatsapp');
  form.append('type', mime);
  const { data } = await axios.post(`${GRAPH_URL}/${pnid}/media`, form,
    { headers: { Authorization: `Bearer ${token()}`, ...form.getHeaders() } });
  return data;
}

/**
 * Remove caracteres não numéricos e garante prefixo 55
 */
function cleanPhone(phone) {
  return toWaPhone(phone);
}

/**
 * Envia mensagem de texto simples via WABA Cloud API.
 * opts.numero ('clinica' | 'crm') força o número; sem ele vale o do contexto.
 */
export async function sendText(phone, message, opts = {}) {
  const to = cleanPhone(phone);

  const payload = {
    messaging_product: 'whatsapp',
    recipient_type: 'individual',
    to,
    type: 'text',
    text: { preview_url: false, body: message }
  };

  try {
    const data = await postMessage(payload, opts);
    console.log(`[waba] sendText → ${to}: OK (id=${data.messages?.[0]?.id})`);
    return data;
  } catch (error) {
    const detail = error.response?.data?.error || error.message;
    console.error(`[waba] sendText → ${to}: ERRO`, detail);
    throw error;
  }
}

/**
 * Envia mensagem interativa com 3 botões de resposta rápida via WABA.
 * Botões: ✅ Confirmar | ❌ Cancelar | 📅 Reagendar
 * title    → cabeçalho (header text, máx 60 chars)
 * description → corpo da mensagem (body, máx 1024 chars)
 * footer   → rodapé opcional (máx 60 chars)
 */
export async function sendButtons(phone, title, description, footer = '', opts = {}) {
  const to = cleanPhone(phone);

  const interactive = {
    type: 'button',
    header: { type: 'text', text: title.substring(0, 60) },
    body: { text: description.substring(0, 1024) },
    action: {
      buttons: [
        { type: 'reply', reply: { id: 'CONFIRMAR', title: '✅ Confirmar' } },
        { type: 'reply', reply: { id: 'CANCELAR',  title: '❌ Cancelar'  } },
        { type: 'reply', reply: { id: 'REAGENDAR', title: '📅 Reagendar' } }
      ]
    }
  };

  if (footer) interactive.footer = { text: footer.substring(0, 60) };

  const payload = {
    messaging_product: 'whatsapp',
    recipient_type: 'individual',
    to,
    type: 'interactive',
    interactive
  };

  try {
    const data = await postMessage(payload, opts);
    console.log(`[waba] sendButtons → ${to}: OK (id=${data.messages?.[0]?.id})`);
    return data;
  } catch (error) {
    const detail = error.response?.data?.error || error.message;
    console.error(`[waba] sendButtons → ${to}: ERRO`, detail);
    throw error;
  }
}

/** Monta o objeto "template" do payload (exposto para os testes). */
export function buildTemplatePayload(to, templateName, bodyParams = [], idioma = 'pt_BR') {
  return {
    messaging_product: 'whatsapp',
    recipient_type: 'individual',
    to,
    type: 'template',
    template: {
      name: templateName,
      language: { code: idioma || 'pt_BR' },
      // Só o corpo leva parâmetros: botões quick reply do template não precisam de parâmetro.
      components: bodyParams.length > 0 ? [
        {
          type: 'body',
          parameters: bodyParams.map(text => ({ type: 'text', text: String(text ?? '').replace(/\s+/g, ' ').trim() || '-' })),
        },
      ] : [],
    },
  };
}

/**
 * Envia mensagem de template aprovado pelo Meta (obrigatório para mensagens
 * iniciadas pela clínica fora da janela de 24h — confirmações, lembretes, campanhas do CRM).
 * bodyParams preenche as variáveis {{1}}, {{2}}... do corpo do template, na ordem.
 * opts: { numero: 'clinica'|'crm', idioma: 'pt_BR' }.
 */
export async function sendTemplate(phone, templateName, bodyParams = [], opts = {}) {
  const to = cleanPhone(phone);
  const payload = buildTemplatePayload(to, templateName, bodyParams, opts.idioma);

  try {
    const data = await postMessage(payload, opts);
    console.log(`[waba] sendTemplate(${templateName}) → ${to}: OK (id=${data.messages?.[0]?.id})`);
    return data;
  } catch (error) {
    const detail = error.response?.data?.error || error.message;
    console.error(`[waba] sendTemplate(${templateName}) → ${to}: ERRO`, detail);
    throw error;
  }
}

/**
 * Lê campos de um número (ex: quality_rating, messaging limit) — usado pelo job de qualidade.
 * Só leitura (GET).
 */
export async function getNumeroInfo(numero, fields) {
  const { data } = await axios.get(`${GRAPH_URL}/${phoneNumberIdDe(numero)}`, {
    params: { fields },
    headers: { Authorization: `Bearer ${token()}` },
  });
  return data;
}

/**
 * Lê campos da conta do WhatsApp Business (WABA_ID), ex.: currency e pricing_analytics —
 * usado pelo job de custo real. Só leitura (GET). Sem WABA_ID, erro.
 */
export async function getWabaInfo(fields) {
  const wabaId = String(process.env.WABA_ID || '').trim();
  if (!wabaId) throw new Error('WABA_ID não configurado');
  const { data } = await axios.get(`${GRAPH_URL}/${wabaId}`, {
    params: { fields },
    headers: { Authorization: `Bearer ${token()}` },
  });
  return data;
}

/**
 * Baixa um arquivo de mídia enviado pelo paciente (ex: nota de voz)
 * a partir do media_id recebido no webhook.
 */
export async function downloadMedia(mediaId) {
  const { data: meta } = await axios.get(`${GRAPH_URL}/${mediaId}`, {
    headers: { Authorization: `Bearer ${token()}` }
  });

  const { data } = await axios.get(meta.url, {
    headers: { Authorization: `Bearer ${token()}` },
    responseType: 'arraybuffer'
  });

  return Buffer.from(data);
}

/**
 * Envia um áudio (Buffer ogg/opus) como nota de voz via WABA:
 * 1. Upload para o Media API da Meta → obtém media_id
 * 2. Envia mensagem tipo "audio" referenciando o media_id
 */
export async function sendAudioMessage(phone, audioBuffer, opts = {}) {
  const to = cleanPhone(phone);

  const upload = await uploadMedia(audioBuffer, 'voice.ogg', 'audio/ogg; codecs=opus', opts);

  const payload = {
    messaging_product: 'whatsapp',
    recipient_type: 'individual',
    to,
    type: 'audio',
    audio: { id: upload.id }
  };

  try {
    const data = await postMessage(payload, opts);
    console.log(`[waba] sendAudioMessage → ${to}: OK (id=${data.messages?.[0]?.id})`);
    return data;
  } catch (error) {
    const detail = error.response?.data?.error || error.message;
    console.error(`[waba] sendAudioMessage → ${to}: ERRO`, detail);
    throw error;
  }
}

/**
 * Envia um documento (ex: PDF do orçamento): upload no Media API → mensagem tipo "document".
 * Só funciona dentro da janela de 24 h de atendimento (o paciente falou com a clínica há pouco).
 */
export async function sendDocument(phone, buffer, filename, caption = '', mime = 'application/pdf', opts = {}) {
  const to = cleanPhone(phone);
  const upload = await uploadMedia(buffer, filename, mime, opts);
  const payload = {
    messaging_product: 'whatsapp', recipient_type: 'individual', to, type: 'document',
    document: { id: upload.id, filename, ...(caption ? { caption } : {}) },
  };
  try {
    const data = await postMessage(payload, opts);
    console.log(`[waba] sendDocument → ${to}: OK (${filename}, id=${data.messages?.[0]?.id})`);
    return data;
  } catch (error) {
    console.error(`[waba] sendDocument → ${to}: ERRO`, error.response?.data?.error || error.message);
    throw error;
  }
}

/**
 * Envia uma resposta ao paciente espelhando o canal usado por ele:
 * replyMode='audio' → gera voz (TTS) e envia como nota de voz
 * replyMode='text' (padrão) → envia texto simples
 * Em caso de falha no TTS, cai para texto — nunca deixa o paciente sem resposta.
 */
export async function reply(phone, message, replyMode = 'text', opts = {}) {
  if (replyMode === 'audio') {
    try {
      const audioBuffer = await synthesizeSpeech(message);
      return await sendAudioMessage(phone, audioBuffer, opts);
    } catch (error) {
      console.error('[waba] Falha ao gerar/enviar áudio de resposta, caindo para texto:', error.message);
      return await sendText(phone, message, opts);
    }
  }
  return await sendText(phone, message, opts);
}
