import 'dotenv/config';
import http from 'http';
import { CallSession } from './call.js';
import { callAction } from './graph.js';

/**
 * Serviço de ligações (processo separado do agente de texto). O webhook do WhatsApp
 * (handlers/webhookHandler.js) repassa para cá os eventos do campo "calls".
 *   POST /calls   { calls: [...] }  (mesmo formato de value.calls da Meta)
 *   GET  /health
 * Variáveis de ambiente (opcionais):
 *   OPENAI_VOICE_MODEL (gpt-realtime-2.1) • OPENAI_VOICE (marin) • VOICE_SILENCE_MS (1100: silêncio que fecha a fala)
 *   VOICE_VAD_THRESHOLD (0.5) • VOICE_BARGE_MS (650: fala sustentada para o paciente cortar o agente)
 *   VOICE_PREBUFFER_MS (80: áudio acumulado antes de cada fala do agente) • VOICE_OPUS_BITRATE (40000)
 *   VOICE_DEBUG_PHONES (grava a ligação em voice/gravacoes/ e loga os eventos de turno)
 *   Teste sem a Meta: node voice/test/loopback.mjs "fala 1" "fala 2" (ver o cabeçalho do arquivo)
 */
const PORT = Number(process.env.VOICE_PORT || 3003);
const MAX_CALLS = Number(process.env.VOICE_MAX_CALLS || 4);
const calls = new Map();

export async function handleCallEvent(ev, { answerFn = callAction } = {}) {
  const id = ev.id;
  if (ev.event === 'connect') {
    if (calls.has(id)) return;
    if (calls.size >= MAX_CALLS) {
      console.warn(`[voz] limite de ${MAX_CALLS} ligações simultâneas — rejeitando ${id}`);
      await answerFn(id, 'reject').catch(() => {});
      return;
    }
    const session = new CallSession({ callId: id, from: ev.from, onEnd: async (s, motivo) => {
      calls.delete(id);
      if (motivo !== 'whatsapp encerrou') await answerFn(id, 'terminate').catch(() => {});
    } });
    calls.set(id, session);
    try {
      const sdp = await session.answer(ev.session?.sdp);
      await answerFn(id, 'pre_accept', sdp);
      await answerFn(id, 'accept', sdp);
      session.start();
      console.log(`[voz] ligação ${id} de ${ev.from} atendida`);
    } catch (e) {
      console.error(`[voz] falha ao atender ${id}:`, e.response?.data?.error?.message || e.message);
      await answerFn(id, 'reject').catch(() => {});
      session.ended = true;
      calls.delete(id);
    }
    return session;
  }
  if (ev.event === 'terminate') {
    const s = calls.get(id);
    if (s) await s.end('whatsapp encerrou');
  }
}

// VOICE_NO_SERVER=1: só importa o handler (usado pelo teste voice/test/loopback.mjs).
if (process.env.VOICE_NO_SERVER !== '1') {
  http.createServer((req, res) => {
    if (req.method === 'GET' && req.url === '/health') {
      res.writeHead(200, { 'Content-Type': 'application/json' });
      return res.end(JSON.stringify({ ok: true, ligacoes_ativas: calls.size }));
    }
    if (req.method === 'POST' && req.url === '/calls') {
      let body = '';
      req.on('data', (c) => { body += c; if (body.length > 1e6) req.destroy(); });
      req.on('end', () => {
        res.writeHead(200).end('ok');
        let payload;
        try { payload = JSON.parse(body || '{}'); } catch { return; }
        for (const ev of payload.calls || []) handleCallEvent(ev).catch(e => console.error('[voz] erro:', e.message));
      });
      return;
    }
    res.writeHead(404).end();
  }).listen(PORT, '127.0.0.1', () => console.log(`[voz] serviço de ligações na porta ${PORT}`));
}
