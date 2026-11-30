import axios from 'axios';

// Calling API da Meta: responder/encerrar chamadas do número da clínica.
const GRAPH = `https://graph.facebook.com/${process.env.WABA_CALLING_API_VERSION || 'v25.0'}`;

export async function callAction(callId, action, sdp) {
  const body = { messaging_product: 'whatsapp', call_id: callId, action };
  if (sdp) body.session = { sdp_type: 'answer', sdp };
  // WABA_DRY_RUN=1 (E2E): nada sai para a Meta, nem a resposta de ligação.
  if (['1', 'true', 'sim', 'yes'].includes(String(process.env.WABA_DRY_RUN || '').trim().toLowerCase())) {
    console.log(`[voz] [DRY-RUN] ${action} da ligação ${callId}: NÃO enviado à Meta`);
    return { success: true, dry_run: true };
  }
  const { data } = await axios.post(`${GRAPH}/${process.env.WABA_PHONE_NUMBER_ID}/calls`, body, {
    headers: { Authorization: `Bearer ${process.env.WABA_TOKEN}` },
    timeout: 10000,
  });
  return data;
}
