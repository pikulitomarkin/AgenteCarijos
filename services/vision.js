import OpenAI from 'openai';
import { registrarCustoIa } from './custoIa.js';

const MODEL = process.env.OPENAI_VISION_MODEL || process.env.OPENAI_MODEL || 'gpt-5.5';

let client = null;
function getClient() {
  if (!client) client = new OpenAI({ apiKey: process.env.OPENAI_API_KEY });
  return client;
}

const PROMPT = `Você lê imagens que pacientes mandam pelo WhatsApp para a Clínica Carijós (BH).
Responda SOMENTE um JSON com:
{
  "tipo": "pedido_medico" | "comprovante_consulta" | "carteirinha_convenio" | "documento_pessoal" | "resultado_exame" | "receita" | "outro",
  "legivel": true|false,
  "exames": ["cada exame pedido, como está escrito, uma entrada por exame (ex: 'RX tórax PA e perfil', 'Eletrocardiograma')"],
  "codigos_tuss": ["códigos de 8 dígitos que aparecerem"],
  "paciente": "nome do paciente se aparecer, senão null",
  "medico": "médico solicitante/da consulta se aparecer, senão null",
  "data": "data que aparece (consulta/pedido), senão null",
  "horario": "horário que aparece, senão null",
  "convenio": "convênio/plano que aparece, senão null",
  "outras_informacoes": "resumo curto do restante relevante (ex: especialidade, clínica/endereço, indicação clínica). Não invente."
}
Regras: transcreva só o que está visível; se não der para ler algo, deixe null ou marque legivel=false. Não dê opinião médica nem interprete resultado de exame.`;

/**
 * Lê uma imagem enviada pelo paciente (pedido médico, print de consulta, carteirinha...)
 * e devolve um texto para entrar na conversa do agente como se o paciente tivesse escrito.
 */
export async function lerImagem(buffer, mimeType = 'image/jpeg', legenda = '', { telefone = null } = {}) {
  const dataUrl = `data:${mimeType};base64,${buffer.toString('base64')}`;
  const params = /^(gpt-5|o\d)/.test(MODEL) ? { reasoning_effort: 'low' } : { temperature: 0 };
  const completion = await getClient().chat.completions.create({
    model: MODEL,
    response_format: { type: 'json_object' },
    messages: [
      { role: 'system', content: PROMPT },
      {
        role: 'user',
        content: [
          { type: 'text', text: legenda ? `Legenda enviada junto: "${legenda}"` : 'Sem legenda.' },
          { type: 'image_url', image_url: { url: dataUrl, detail: 'high' } },
        ],
      },
    ],
    ...params,
  });
  // Custo da leitura (entra no teto diário do CRM); não espera nem falha o atendimento.
  registrarCustoIa({ usage: completion.usage, modelo: MODEL, telefone });
  let info;
  try { info = JSON.parse(completion.choices[0].message.content || '{}'); } catch { info = { tipo: 'outro', legivel: false }; }
  return info;
}

/** Texto que vai para o histórico do agente representando a imagem. */
export function imagemComoTexto(info, legenda = '') {
  const partes = [`[O paciente enviou uma IMAGEM${legenda ? ` com a legenda: "${legenda}"` : ''}. Leitura automática da imagem (tipo: ${info.tipo || 'outro'}${info.legivel === false ? ', parcialmente ilegível' : ''}):`];
  if (info.exames?.length) partes.push(`exames pedidos: ${info.exames.join('; ')}`);
  if (info.codigos_tuss?.length) partes.push(`códigos: ${info.codigos_tuss.join(', ')}`);
  for (const [k, rotulo] of [['paciente', 'paciente'], ['medico', 'médico'], ['data', 'data'], ['horario', 'horário'], ['convenio', 'convênio'], ['outras_informacoes', 'outras informações']]) {
    if (info[k]) partes.push(`${rotulo}: ${info[k]}`);
  }
  return `${partes.join(' | ')}]`;
}
