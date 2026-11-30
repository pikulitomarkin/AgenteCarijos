/**
 * Follow-up do CRM (a cada 15 min; só com WABA_PHONE_NUMBER_ID_CRM).
 *
 * 1. Oferta de médico (R1, R2, R3, A1, A2, A3) enviada há 3 dias sem resposta → cria o disparo
 *    FUP (crm_oferta_followup) com o profissional e os próximos dias ainda livres (recalculados).
 *    Sem vaga, não envia (fica um FUP 'cancelado' como registro, para não tentar de novo).
 * 2. Sem resposta: 3 dias → etapa 'sem_resposta'; 7 dias depois do último envio (FUP, C1, C1b,
 *    C2, E1) → 'perdido' motivo 'sem_resposta'. Oferta que não teve FUP: 10 dias.
 * 3. Agenda: consulta criada por qualquer canal para o telefone de um contato até 30 dias depois
 *    do disparo → 'agendado'. Consulta 'atendido' → 'compareceu' (valor_real). Falta → 'faltou' +
 *    disparo FALTA (crm_reagendar_falta) no dia seguinte:
 *      - consulta com status 'faltou' (marcada pela recepção na Agenda; migração 013) — fonte principal;
 *      - fallback, só enquanto a clínica não usa o status 'faltou' (nenhuma consulta 'faltou' nos
 *        últimos 60 dias, ou o status ainda não existe): consulta que passou sem 'atendido', com
 *        outra consulta do mesmo médico no dia 'atendido' (prova de que a recepção registrou o dia).
 *    Contato em 'faltou' cuja consulta foi corrigida para 'atendido' → 'compareceu' (FALTA pendente cancelado).
 * 4. Conversa com atendente parada há 4 h → crm_lembretes para o responsável.
 */
import cron from 'node-cron';
import { supabase } from '../services/supabase.js';
import { crmAtivo } from '../services/numeroContext.js';
import { phoneVariants } from '../services/phone.js';
import { horariosLivresPorDia, resolverMedicoPorNome } from '../services/aiTools.js';
import { HUMAN_STATUSES } from '../services/atendimento.js';
import * as crm from '../services/crm.js';

const DIA_MS = 24 * 60 * 60 * 1000;
export const TRILHAS_OFERTA = ['R1', 'R2', 'R3', 'A1', 'A2', 'A3'];
const ENVIADOS = ['enviado', 'entregue', 'lido'];
const NA_FILA = ['pendente', 'enviando', 'pausado'];

// ── Utilidades ─────────────────────────────────────────────────────────────────────────

async function todas(montar, pagina = 1000, maxPaginas = 50) {
  const out = [];
  for (let i = 0; i < maxPaginas; i++) {
    const { data, error } = await montar().range(i * pagina, (i + 1) * pagina - 1);
    if (error) throw error;
    out.push(...(data || []));
    if (!data || data.length < pagina) break;
  }
  return out;
}

async function emLotes(valores, tamanho, fn) {
  const unicos = [...new Set(valores.filter(v => v != null))];
  const out = [];
  for (let i = 0; i < unicos.length; i += tamanho) out.push(...((await fn(unicos.slice(i, i + tamanho))) || []));
  return out;
}

const DIAS_SEMANA = ['no domingo', 'na segunda', 'na terça', 'na quarta', 'na quinta', 'na sexta', 'no sábado'];

/** "na quinta (03/12) pela manhã e na sexta (04/12) à tarde" a partir de [{ data, livres }]. */
export function fraseDias(dias) {
  const partes = dias.map(({ data, livres }) => {
    const [y, m, d] = data.split('-').map(Number);
    const dow = new Date(Date.UTC(y, m - 1, d)).getUTCDay();
    const manha = livres.filter(t => t < '12:00').length;
    const tarde = livres.length - manha;
    return `${DIAS_SEMANA[dow]} (${crm.ddmm(data)}) ${manha >= tarde ? 'pela manhã' : 'à tarde'}`;
  });
  return partes.length > 1 ? `${partes.slice(0, -1).join(', ')} e ${partes[partes.length - 1]}` : partes[0] || '';
}

/** "FRANCINE GUERRA DA CRUZ" → "Francine Guerra da Cruz". */
export function nomeBonito(nome) {
  return String(nome || '').toLowerCase().replace(/\s+/g, ' ').trim()
    .split(' ').map(p => (['da', 'de', 'do', 'das', 'dos', 'e'].includes(p) ? p : p.charAt(0).toUpperCase() + p.slice(1))).join(' ');
}

function primeiroNome(contato) {
  return contato.primeiro_nome || nomeBonito(String(contato.nome || '').split(' ')[0]) || 'tudo bem';
}

async function contatosPorId(ids) {
  const lista = await emLotes(ids, 200, async (lote) => (await supabase.from('crm_contatos').select('*').in('id', lote)).data);
  return new Map(lista.map(c => [c.id, c]));
}

async function optOutsDe(telefones) {
  const lista = await emLotes(telefones, 200, async (lote) => (await supabase.from('crm_opt_out').select('telefone, origem').in('telefone', lote)).data);
  return new Map(lista.map(o => [o.telefone, o]));
}

// ── 1. Follow-up de oferta ─────────────────────────────────────────────────────────────

export async function criarFollowups({ agora = new Date() } = {}) {
  const hoje = crm.agoraBRT(agora).data;
  const ofertas = await todas(() => supabase.from('crm_disparos').select('*')
    .in('trilha', TRILHAS_OFERTA).in('status', ENVIADOS)
    .lte('enviado_em', new Date(agora.getTime() - 3 * DIA_MS).toISOString())
    .gte('enviado_em', new Date(agora.getTime() - 30 * DIA_MS).toISOString())
    .order('id'));
  if (!ofertas.length) return 0;

  const jaTem = new Set((await emLotes(ofertas.map(o => o.id), 200, async (lote) =>
    (await supabase.from('crm_disparos').select('depende_de').eq('trilha', 'FUP').in('depende_de', lote)).data)).map(f => f.depende_de));
  const pendentes = ofertas.filter(o => !jaTem.has(o.id));
  if (!pendentes.length) return 0;
  const contatos = await contatosPorId(pendentes.map(o => o.contato_id));
  const optOut = await optOutsDe([...contatos.values()].map(c => c.telefone));
  const templates = await crm.carregarTemplates();
  const medicos = new Map();
  let criados = 0;

  for (const o of pendentes) {
    const contato = contatos.get(o.contato_id);
    if (!contato || !['enviado', 'sem_resposta'].includes(contato.etapa) || optOut.has(contato.telefone)) continue;

    let doctorId = o.doctor_id;
    if (!doctorId && o.profissional_ofertado) {
      if (!medicos.has(o.profissional_ofertado)) medicos.set(o.profissional_ofertado, (await resolverMedicoPorNome(o.profissional_ofertado))?.id || null);
      doctorId = medicos.get(o.profissional_ofertado);
    }
    const base = {
      id_externo: `FUP-${o.id}`, campanha_id: o.campanha_id, contato_id: o.contato_id, trilha: 'FUP', prioridade: 0,
      agendado_para: hoje, template_nome: 'crm_oferta_followup', template_idioma: 'pt_BR',
      especialidade: o.especialidade, profissional_ofertado: o.profissional_ofertado, doctor_id: doctorId || null,
      depende_de: o.id, chance: o.chance, ticket: o.ticket, variante: o.variante ?? null, onda: o.onda ?? null,
    };
    // Próximos dias livres a partir de amanhã (o FUP sai hoje ou no próximo dia útil).
    const dias = doctorId ? (await horariosLivresPorDia(doctorId, crm.somarDias(hoje, 1), crm.somarDias(hoje, 14), { hoje })).slice(0, 2) : [];
    if (!dias.length) {
      await supabase.from('crm_disparos').upsert({ ...base, status: 'cancelado', motivo_status: doctorId ? 'sem vaga para o follow-up' : 'profissional não encontrado para o follow-up', variaveis: [] }, { onConflict: 'id_externo', ignoreDuplicates: true });
      await crm.mudarEtapa(contato, 'sem_resposta', { de: ['enviado'] });
      continue;
    }
    // {{2}} do FUP = como a oferta original citou o profissional (penúltima variável das ofertas).
    const vars = Array.isArray(o.variaveis) ? o.variaveis : [];
    const profissional = (vars.length >= 3 ? vars[vars.length - 2] : null) || o.profissional_ofertado;
    const variaveis = [vars[0] || primeiroNome(contato), profissional, fraseDias(dias)];
    const semana = crm.semanaDe(dias[0].data);
    const { error } = await supabase.from('crm_disparos').upsert({
      ...base, variaveis, status: 'pendente', semana_inicio: semana.inicio, semana_fim: semana.fim,
      texto: crm.renderizar(templates.get('crm_oferta_followup')?.corpo, variaveis),
    }, { onConflict: 'id_externo', ignoreDuplicates: true });
    if (error) { console.error('[crm-followup] não criou FUP:', error.message); continue; }
    criados++;
    await crm.registrarEvento(contato.id, 'sistema', `Follow-up programado (${profissional}: ${variaveis[2]})`, {}, o.id);
    await crm.mudarEtapa(contato, 'sem_resposta', { de: ['enviado'] });
  }
  return criados;
}

// ── 2. Sem resposta → perdido ──────────────────────────────────────────────────────────

export async function atualizarSemResposta({ agora = new Date() } = {}) {
  const enviados = await todas(() => supabase.from('crm_disparos').select('id, contato_id, trilha, enviado_em')
    .in('status', ENVIADOS)
    .lte('enviado_em', new Date(agora.getTime() - 3 * DIA_MS).toISOString())
    .gte('enviado_em', new Date(agora.getTime() - 60 * DIA_MS).toISOString())
    .order('id'));
  const candidatos = enviados.filter(d => d.trilha !== 'FALTA');
  if (!candidatos.length) return { sem_resposta: 0, perdidos: 0 };
  const ids = candidatos.map(d => d.contato_id);
  const contatos = await contatosPorId(ids);
  // Último envio de cada contato e se ainda há algo na fila para ele (ex.: FUP ou C1b programado).
  const ultimos = new Map();
  const naFila = new Set();
  for (const d of await emLotes(ids, 200, async (lote) =>
    (await supabase.from('crm_disparos').select('contato_id, status, enviado_em').in('contato_id', lote)).data)) {
    if (NA_FILA.includes(d.status)) naFila.add(d.contato_id);
    if (d.enviado_em && (!ultimos.has(d.contato_id) || d.enviado_em > ultimos.get(d.contato_id))) ultimos.set(d.contato_id, d.enviado_em);
  }

  let semResposta = 0, perdidos = 0;
  for (const d of candidatos) {
    const contato = contatos.get(d.contato_id);
    if (!contato || !['enviado', 'sem_resposta'].includes(contato.etapa)) continue;
    if (naFila.has(contato.id) || ultimos.get(contato.id) !== d.enviado_em) continue;
    const idade = agora.getTime() - new Date(d.enviado_em).getTime();
    const prazoPerdido = (TRILHAS_OFERTA.includes(d.trilha) ? 10 : 7) * DIA_MS;
    if (idade >= prazoPerdido) {
      if (await crm.mudarEtapa(contato, 'perdido', { de: ['enviado', 'sem_resposta'], motivo: 'sem_resposta' })) perdidos++;
    } else if (await crm.mudarEtapa(contato, 'sem_resposta', { de: ['enviado'] })) {
      semResposta++;
    }
  }
  return { sem_resposta: semResposta, perdidos };
}

// ── 3. Agenda ──────────────────────────────────────────────────────────────────────────

const CAMPOS_CONSULTA = 'id, patient_phone, patient_name, doctor_id, doctor_name, date, time, status, created_at, deleted_at, consultation_value';

/** select em appointments; se a coluna consultation_value não existir, repete sem ela. */
async function selecionarConsultas(montar) {
  try {
    return await todas(() => montar(CAMPOS_CONSULTA));
  } catch (err) {
    if (!/consultation_value/.test(err.message || '')) throw err;
    return todas(() => montar(CAMPOS_CONSULTA.replace(', consultation_value', '')));
  }
}

let ultimaSincronizacao = 0;

export async function sincronizarAgenda({ agora = new Date() } = {}) {
  const hoje = crm.agoraBRT(agora).data;
  const templates = await crm.carregarTemplates();
  const resultado = { agendados: 0, compareceram: 0, faltaram: 0 };

  // 3a. Consultas novas (qualquer canal) de telefones de contatos do CRM.
  const desde = new Date(Math.max(agora.getTime() - 30 * DIA_MS, ultimaSincronizacao - 60 * 60 * 1000)).toISOString();
  const novas = await selecionarConsultas((campos) => supabase.from('appointments').select(campos)
    .gte('created_at', desde).is('deleted_at', null).not('status', 'in', '("cancelado","bloqueado")').order('id'));
  ultimaSincronizacao = agora.getTime();
  if (novas.length) {
    const porTelefone = new Map();
    for (const a of novas) {
      const tel = crm.telefoneCanonico(a.patient_phone);
      if (tel) (porTelefone.get(tel) || porTelefone.set(tel, []).get(tel)).push(a);
    }
    const contatos = await emLotes([...porTelefone.keys()], 200, async (lote) =>
      (await supabase.from('crm_contatos').select('*').in('telefone', lote)).data);
    const disparos = await emLotes(contatos.map(c => c.id), 200, async (lote) =>
      (await supabase.from('crm_disparos').select('id, contato_id, enviado_em, ticket').in('contato_id', lote).not('enviado_em', 'is', null)).data);
    for (const contato of contatos) {
      if (['compareceu'].includes(contato.etapa)) continue;
      const consultas = (porTelefone.get(contato.telefone) || []).sort((a, b) => String(a.created_at).localeCompare(String(b.created_at)));
      for (const a of consultas) {
        if (contato.appointment_id === a.id) break;
        const criada = new Date(a.created_at).getTime();
        const disparo = disparos.filter(d => d.contato_id === contato.id)
          .filter(d => { const e = new Date(d.enviado_em).getTime(); return e <= criada && criada - e <= 30 * DIA_MS; })
          .sort((x, y) => String(y.enviado_em).localeCompare(String(x.enviado_em)))[0];
        if (!disparo) continue;
        if (contato.etapa === 'agendado' && contato.appointment_id) break; // já tem consulta acompanhada
        const ok = await crm.mudarEtapa(contato, 'agendado', {
          extra: { appointment_id: a.id, consulta_data: a.date, valor_esperado: a.consultation_value ?? disparo.ticket ?? null },
          descricao: `Consulta marcada (${nomeBonito(a.doctor_name)}, ${crm.ddmm(a.date)})`,
        });
        if (ok) {
          resultado.agendados++;
          await crm.registrarEvento(contato.id, 'agendamento', `Consulta marcada com ${nomeBonito(a.doctor_name)} para ${crm.ddmm(a.date)}`, { appointment_id: a.id }, disparo.id);
          await crm.cancelarPendentesMarketing(contato.id, 'contato já agendou');
        }
        break;
      }
    }
  }

  // 3b. Comparecimento e falta das consultas acompanhadas.
  const agendados = await todas(() => supabase.from('crm_contatos').select('*').in('etapa', ['agendado', 'faltou']).not('appointment_id', 'is', null).order('id'));
  if (!agendados.length) return resultado;
  const consultas = new Map((await emLotes(agendados.map(c => c.appointment_id), 200, (lote) =>
    selecionarConsultas((campos) => supabase.from('appointments').select(campos).in('id', lote).order('id')))).map(a => [a.id, a]));
  const evidencia = new Map(); // médico|data → houve 'atendido' no dia?
  let heuristica = null; // a heurística de falta vale? (só se a clínica não usa o status 'faltou')

  for (const contato of agendados) {
    const a = consultas.get(contato.appointment_id);
    if (!a) continue;
    if (contato.etapa === 'faltou') {
      // A recepção corrigiu a falta (ex.: marcou 'atendido' depois): compareceu, e o FALTA não sai.
      if (a.status === 'atendido' && await crm.mudarEtapa(contato, 'compareceu', { de: ['faltou'], extra: { valor_real: a.consultation_value ?? contato.valor_esperado ?? null }, descricao: `Compareceu à consulta de ${crm.ddmm(a.date)} (falta corrigida na agenda)` })) {
        resultado.compareceram++;
        await supabase.from('crm_disparos').update({ status: 'cancelado', motivo_status: 'falta corrigida: compareceu' })
          .eq('contato_id', contato.id).eq('trilha', 'FALTA').in('status', ['pendente', 'pausado']);
      }
      continue;
    }
    if (a.status === STATUS_FALTOU) {
      if (!(await crm.mudarEtapa(contato, 'faltou', { de: ['agendado'], descricao: `Faltou à consulta de ${crm.ddmm(a.date)} (marcado na agenda)` }))) continue;
      resultado.faltaram++;
      await criarDisparoFalta(contato, a, hoje, templates);
      continue;
    }
    if (a.status === 'atendido') {
      if (await crm.mudarEtapa(contato, 'compareceu', { de: ['agendado'], extra: { valor_real: a.consultation_value ?? contato.valor_esperado ?? null } })) resultado.compareceram++;
      continue;
    }
    if (a.status === 'cancelado' || a.deleted_at) {
      const { data: outra } = await supabase.from('appointments').select('id, date').in('patient_phone', phoneVariants(contato.telefone))
        .is('deleted_at', null).not('status', 'in', '("cancelado","bloqueado","faltou")').gte('date', hoje).order('date').limit(1);
      if (outra?.[0]) {
        await supabase.from('crm_contatos').update({ appointment_id: outra[0].id, consulta_data: outra[0].date, updated_at: new Date().toISOString() }).eq('id', contato.id);
        await crm.registrarEvento(contato.id, 'agendamento', `Consulta remarcada para ${crm.ddmm(outra[0].date)}`, { appointment_id: outra[0].id });
      } else {
        await crm.mudarEtapa(contato, 'respondeu', { de: ['agendado'], descricao: 'Consulta cancelada: voltou para "respondeu"' });
      }
      continue;
    }
    if (!(a.date < hoje) || !['agendado', 'confirmado', 'encaixe'].includes(a.status)) continue;
    if (heuristica === null) heuristica = !(await statusFaltouEmUso(hoje));
    if (!heuristica) continue; // a recepção marca as faltas na agenda: sem 'faltou', não é falta
    const chave = `${a.doctor_id}|${a.date}`;
    if (!evidencia.has(chave)) {
      const { data: atendidos } = await supabase.from('appointments').select('id').eq('doctor_id', a.doctor_id).eq('date', a.date)
        .eq('status', 'atendido').is('deleted_at', null).limit(1);
      evidencia.set(chave, !!atendidos?.length);
    }
    if (!evidencia.get(chave)) continue; // a recepção não registrou o dia: não dá para afirmar falta
    if (!(await crm.mudarEtapa(contato, 'faltou', { de: ['agendado'], descricao: `Faltou à consulta de ${crm.ddmm(a.date)} (sem registro de atendimento)` }))) continue;
    resultado.faltaram++;
    await criarDisparoFalta(contato, a, hoje, templates);
  }
  return resultado;
}

export const STATUS_FALTOU = 'faltou';

/**
 * A clínica já marca faltas com o status 'faltou' (migração 013)? Sim se houve alguma consulta
 * 'faltou' nos últimos 60 dias. Status inexistente ou erro na consulta → não (usa a heurística).
 */
export async function statusFaltouEmUso(hoje) {
  try {
    const { data, error } = await supabase.from('appointments').select('id')
      .eq('status', STATUS_FALTOU).gte('date', crm.somarDias(hoje, -60)).limit(1);
    if (error) return false;
    return !!data?.length;
  } catch {
    return false;
  }
}

async function criarDisparoFalta(contato, a, hoje, templates) {
  const { data: ult } = await supabase.from('crm_disparos').select('profissional_ofertado, doctor_id, campanha_id, variante, onda')
    .eq('contato_id', contato.id).not('enviado_em', 'is', null).order('enviado_em', { ascending: false }).limit(1);
  const u = ult?.[0];
  const profissional = (u?.doctor_id === a.doctor_id && u?.profissional_ofertado) || nomeBonito(a.doctor_name);
  const variaveis = [primeiroNome(contato), profissional, crm.ddmm(a.date)];
  const diaSeguinte = crm.somarDias(a.date, 1);
  await supabase.from('crm_disparos').upsert({
    id_externo: `FALTA-${a.id}`, campanha_id: contato.campanha_id || u?.campanha_id || null, contato_id: contato.id,
    trilha: 'FALTA', prioridade: 0, agendado_para: diaSeguinte > hoje ? diaSeguinte : hoje,
    template_nome: 'crm_reagendar_falta', template_idioma: 'pt_BR', variaveis,
    texto: crm.renderizar(templates.get('crm_reagendar_falta')?.corpo, variaveis),
    profissional_ofertado: profissional, doctor_id: a.doctor_id, status: 'pendente',
    variante: u?.variante ?? null, // onda nula: mensagem operacional, não depende das ondas liberadas
  }, { onConflict: 'id_externo', ignoreDuplicates: true });
}

// ── 4. Lembrete para a atendente ───────────────────────────────────────────────────────

export async function lembretesAtendente({ agora = new Date() } = {}) {
  const contatos = await todas(() => supabase.from('crm_contatos').select('*').eq('etapa', 'atendente').order('id'));
  let criados = 0;
  const limite = new Date(agora.getTime() - 4 * 60 * 60 * 1000).toISOString();
  for (const c of contatos) {
    const { data: convs } = await supabase.from('ai_conversations').select('id, last_message_at')
      .in('patient_phone', phoneVariants(c.telefone)).in('atendimento_status', HUMAN_STATUSES)
      .order('last_message_at', { ascending: false }).limit(1);
    const conv = convs?.[0];
    if (!conv || !conv.last_message_at || conv.last_message_at > limite) continue;
    const { data: abertos } = await supabase.from('crm_lembretes').select('id').eq('contato_id', c.id)
      .eq('concluido', false).gte('created_at', conv.last_message_at).limit(1);
    if (abertos?.length) continue;
    await supabase.from('crm_lembretes').insert({
      contato_id: c.id, titulo: `Conversa parada há 4 h: retomar o atendimento de ${c.nome || c.primeiro_nome || c.telefone}`,
      vence_em: agora.toISOString(), responsavel_id: c.responsavel_id || null, responsavel_nome: c.responsavel_nome || null,
      criado_por_nome: 'Agente IA',
    });
    await crm.registrarEvento(c.id, 'lembrete', 'Lembrete automático: conversa com a atendente parada há 4 horas');
    criados++;
  }
  return criados;
}

// ── Job ────────────────────────────────────────────────────────────────────────────────

let emAndamento = false;

export async function rodadaFollowup(deps = {}) {
  if (!crmAtivo() || emAndamento) return null;
  emAndamento = true;
  const r = {};
  try {
    for (const [nome, fn] of [['followups', criarFollowups], ['sem_resposta', atualizarSemResposta], ['agenda', sincronizarAgenda], ['lembretes', lembretesAtendente]]) {
      try { r[nome] = await fn(deps); } catch (err) { console.error(`[crm-followup] erro em ${nome}:`, err.message); }
    }
    return r;
  } finally {
    emAndamento = false;
  }
}

export function initCrmFollowupJob() {
  cron.schedule('*/15 * * * *', () => {
    rodadaFollowup().then(r => r && console.log('[crm-followup]', JSON.stringify(r))).catch(err => console.error('[crm-followup] erro:', err.message));
  }, { timezone: 'America/Sao_Paulo' });
  console.log('[crm-followup] follow-up do CRM registrado (a cada 15 min)');
}

export function __resetFollowup() {
  ultimaSincronizacao = 0;
  emAndamento = false;
}
