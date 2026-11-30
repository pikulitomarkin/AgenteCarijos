import { supabase } from '../services/supabase.js';

/**
 * Texto (ou áudio já transcrito) recebido enquanto há um lembrete de consulta pendente.
 *
 * Antes, um classificador externo (DeepSeek) tentava adivinhar CONFIRMAR/CANCELAR/REAGENDAR.
 * A chave dele expirou e toda chamada dava 401 → a intenção saía sempre DESCONHECIDO e a
 * mensagem já ia para o agente de IA. O agente cobre esse caso por completo: recebe no prompt
 * os "Lembretes recentes enviados a este paciente" e tem as ferramentas confirmar_consulta,
 * remarcar_consulta e cancelar_consulta. Então o classificador saiu, sem serviço externo:
 * aqui só registramos a resposta no lembrete e devolvemos false para quem chamou encaminhar
 * ao agente — exatamente o fluxo que já valia em produção, sem o erro 401 no log.
 *
 * Os botões do lembrete (Confirmar/Cancelar/Reagendar) e a escolha 1/2/3 do reagendamento
 * continuam no buttonHandler / webhookHandler, sem mudança.
 *
 * Devolve false = "não resolvido aqui; encaminhe ao agente".
 */
export async function textHandler(notification, text, replyMode = 'text') {
  try {
    await supabase
      .from('whatsapp_notifications')
      .update({
        patient_response: text,
        response_type: replyMode === 'audio' ? 'audio' : 'text',
        ai_intent: 'AGENTE_IA', // a interpretação é feita pelo agente de IA
        ai_confidence: null,
        responded_at: new Date().toISOString(),
      })
      .eq('id', notification.id);
  } catch (error) {
    console.error('[text] Erro ao registrar a resposta no lembrete:', error.message);
  }
  console.log('[text] Resposta em texto ao lembrete: encaminhando ao agente de IA');
  return false;
}
