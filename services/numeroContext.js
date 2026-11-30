/**
 * Qual número de WhatsApp está sendo usado no processamento atual.
 *
 * A clínica tem dois números na mesma WABA (mesmo WABA_TOKEN):
 *  - 'clinica' → WABA_PHONE_NUMBER_ID (o de sempre: lembretes, agente, ligações);
 *  - 'crm'     → WABA_PHONE_NUMBER_ID_CRM (campanhas do CRM; o mesmo agente atende).
 *
 * O webhook descobre o número pelo value.metadata.phone_number_id e roda todo o
 * processamento dentro de comNumero(canal, ...). Assim qualquer envio feito no meio do
 * caminho (resposta do agente, PDF de orçamento, aviso de áudio longo) sai pelo mesmo
 * número que recebeu a mensagem, sem precisar passar o número de função em função.
 *
 * Sem WABA_PHONE_NUMBER_ID_CRM o CRM fica desligado e tudo é 'clinica' (comportamento atual).
 */
import { AsyncLocalStorage } from 'node:async_hooks';

const als = new AsyncLocalStorage();

/** O CRM está configurado (existe o segundo número)? */
export function crmAtivo() {
  return !!process.env.WABA_PHONE_NUMBER_ID_CRM;
}

/** Canal ('clinica' | 'crm') a partir do phone_number_id que veio no webhook. */
export function canalDoPhoneNumberId(phoneNumberId) {
  if (crmAtivo() && phoneNumberId && String(phoneNumberId) === String(process.env.WABA_PHONE_NUMBER_ID_CRM)) return 'crm';
  return 'clinica';
}

/** phone_number_id da Meta para o canal. Pedir 'crm' sem o número configurado é erro (nunca cai na clínica). */
export function phoneNumberIdDe(numero) {
  if (numero === 'crm') {
    if (!crmAtivo()) throw new Error('Número do CRM não configurado (WABA_PHONE_NUMBER_ID_CRM)');
    return process.env.WABA_PHONE_NUMBER_ID_CRM;
  }
  return process.env.WABA_PHONE_NUMBER_ID;
}

/** Normaliza o valor recebido de fora (API interna, banco): só 'crm' ou 'clinica'. */
export function normalizarNumero(numero) {
  return numero === 'crm' ? 'crm' : 'clinica';
}

/** Executa fn com o número definido para todos os envios feitos dentro dela. */
export function comNumero(numero, fn) {
  return als.run({ numero: normalizarNumero(numero) }, fn);
}

/** Número do processamento atual (padrão: clínica). */
export function numeroAtual() {
  return als.getStore()?.numero || 'clinica';
}
