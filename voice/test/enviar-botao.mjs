/**
 * Envia a um número de teste uma mensagem com botão "Ligar" (Calling API), para testar
 * o atendimento por voz enquanto o ícone de ligação está escondido para os pacientes.
 * A pessoa precisa ter mandado mensagem para a clínica nas últimas 24h.
 *   node voice/test/enviar-botao.mjs 31999999999
 */
import 'dotenv/config';
import axios from 'axios';
import { toWaPhone } from '../../services/phone.js';

const to = toWaPhone(process.argv[2] || '');
if (!to) { console.error('Informe o número: node voice/test/enviar-botao.mjs 31999999999'); process.exit(1); }
try {
  const { data } = await axios.post(`https://graph.facebook.com/v25.0/${process.env.WABA_PHONE_NUMBER_ID}/messages`, {
    messaging_product: 'whatsapp',
    recipient_type: 'individual',
    to,
    type: 'interactive',
    interactive: {
      type: 'voice_call',
      body: { text: 'Teste do atendimento por voz da Clínica Carijós. Toque no botão abaixo para ligar.' },
      action: { name: 'voice_call', parameters: { display_text: 'Ligar para a clínica', ttl_minutes: 120 } },
    },
  }, { headers: { Authorization: `Bearer ${process.env.WABA_TOKEN}` } });
  console.log('enviado:', data.messages?.[0]?.id);
} catch (e) {
  console.error('erro:', JSON.stringify(e.response?.data?.error || e.message));
  process.exit(1);
}
