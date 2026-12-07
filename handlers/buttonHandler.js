import { supabase } from '../services/supabase.js';
import { confirmAppointment } from '../actions/confirmAppointment.js';
import { cancelAppointment } from '../actions/cancelAppointment.js';
import { rescheduleFlow } from '../actions/rescheduleFlow.js';
import { processAgentMessage } from '../services/aiAgent.js';
import { reply } from '../services/whatsappApi.js';

/**
 * "Reagendar" do lembrete: o agente de IA remarca com a agenda real (mesmo fluxo do chat).
 * O fluxo antigo (rescheduleFlow) falhava com "column doctors.name does not exist" e o paciente
 * recebia só um pedido de desculpas. Ele continua como reserva se o agente falhar.
 */
async function reagendarComAgente(appt, notification) {
  const [y, m, d] = String(appt?.date || '').split('-');
  const quando = y ? ` do dia ${d}/${m}` : '';
  const hora = appt?.time ? ` às ${String(appt.time).slice(0, 5)}` : '';
  const medico = appt?.doctor_name ? ` com ${appt.doctor_name}` : '';
  const texto = `Quero remarcar minha consulta${quando}${hora}${medico}.`;
  const answer = await processAgentMessage({ patientPhone: notification.patient_phone, patientName: notification.patient_name, userText: texto });
  if (answer) await reply(notification.patient_phone, answer, 'text');
}

/**
 * Processa clique em botão (CONFIRMAR, CANCELAR, REAGENDAR)
 */
export async function buttonHandler(notification, buttonId) {
  try {
    console.log(`[button] ${notification.patient_name} clicou: ${buttonId}`);

    // Atualizar notificação com resposta do botão
    await supabase
      .from('whatsapp_notifications')
      .update({
        button_clicked: buttonId,
        response_type: 'button',
        ai_intent: buttonId,
        ai_confidence: 1.0,
        responded_at: new Date().toISOString()
      })
      .eq('id', notification.id);

    const appt = notification.appointments;

    // Executar ação correspondente
    switch (buttonId) {
      case 'CONFIRMAR':
        await confirmAppointment(appt, notification);
        break;
      case 'CANCELAR':
        await cancelAppointment(appt, notification);
        break;
      case 'REAGENDAR':
        try {
          await reagendarComAgente(appt, notification);
        } catch (err) {
          console.error('[button] agente falhou no reagendamento, usando o fluxo antigo:', err.message);
          await rescheduleFlow(appt, notification);
        }
        break;
      default:
        console.log(`[button] Botão desconhecido: ${buttonId}`);
    }
  } catch (error) {
    console.error('[button] Erro:', error);
  }
}
