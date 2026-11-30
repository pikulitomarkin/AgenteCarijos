/**
 * Disparador do CRM (a cada minuto; só com WABA_PHONE_NUMBER_ID_CRM).
 *
 * Envia os crm_disparos 'pendente' com agendado_para ≤ hoje, pelo número do CRM, na ordem
 * agendado_para → prioridade (= ordem_no_dia) → horario_sugerido. O que não couber no dia
 * (limite ou teto de gasto) continua 'pendente' e sai no próximo dia útil, antes das
 * mensagens daquele dia (a ordem por agendado_para garante isso).
 *
 * Travas, em ordem: horário (crm_config.horario, Brasília) e feriados; pausa global; limite do
 * dia (rampa opcional e limite da conta − cota da clínica); teto de gasto (R$/dia: Meta + IA);
 * trilha/profissional/campanha pausados; ondas liberadas; opt-out; etapa do contato;
 * dependência (C1b → C1); regra das vagas (agenda cheia → 'pausado').
 * Cada envio é "reservado" com update ... where status='pendente' (status 'enviando'), então
 * duas rodadas ao mesmo tempo (ou dois processos) nunca mandam o mesmo disparo.
 */
import cron from 'node-cron';
import { supabase } from '../services/supabase.js';
import { sendTemplate, dryRun } from '../services/whatsappApi.js';
import { crmAtivo } from '../services/numeroContext.js';
import { contarVagasLivres, resolverMedicoPorNome } from '../services/aiTools.js';
import * as crm from '../services/crm.js';

const DIA_MS = 24 * 60 * 60 * 1000;
const FERIADOS = ['12-08', '12-24', '12-25', '12-31']; // 08/12 (BH), 24, 25 e 31/12
const TRAVADO_MS = 10 * 60 * 1000; // 'enviando' há mais que isso = processo caiu no meio do envio
const REAVALIAR_MS = 60 * 60 * 1000; // pausados por agenda cheia: reavalia a cada hora
// Contato nestas etapas não recebe mais marketing (já respondeu, está com a equipe, agendou...).
const ETAPAS_SEM_MARKETING = new Set(['respondeu', 'atendente', 'agendado', 'compareceu', 'faltou', 'perdido']);
// Erros da Meta que indicam limite/bloqueio temporário: devolve para a fila e encerra a rodada.
const ERROS_TEMPORARIOS = new Set([4, 80007, 130429, 131056, 131048, 131031, 131042, 190, 368]);

// ── Regras puras (testadas em tests/crm.test.mjs) ──────────────────────────────────────

export function ehFeriado(dataISO) {
  return FERIADOS.includes(String(dataISO).slice(5));
}

const paraMin = (hhmm) => { const [h, m] = String(hhmm).split(':').map(Number); return h * 60 + (m || 0); };

/** Janela de envio do dia [início, fim) em minutos, ou null (não envia). */
export function janelaDoDia(horario, diaSemana) {
  const faixa = diaSemana === 0 ? horario?.domingo : diaSemana === 6 ? horario?.sabado : horario?.dias_uteis;
  if (!Array.isArray(faixa) || faixa.length < 2) return null;
  return [paraMin(faixa[0]), paraMin(faixa[1])];
}

export function dentroDoHorario(horario, { data, minutos, diaSemana }) {
  if (ehFeriado(data)) return false;
  const j = janelaDoDia(horario, diaSemana);
  return !!j && minutos >= j[0] && minutos < j[1];
}

const numero = (v) => (v === null || v === undefined || v === '' || !Number.isFinite(Number(v)) ? null : Number(v));

/**
 * Máximo de mensagens do CRM no dia: menor entre a rampa do dia (teto opcional, v2) e
 * limite da conta − cota reservada à clínica (quando o limite da conta é conhecido).
 * Sem nenhum dos dois: sem limite de quantidade (o teto de gasto governa).
 */
export function limiteDoDia(cfg, dataISO) {
  const limites = [];
  const rampa = numero(cfg?.rampa?.[dataISO]);
  if (rampa !== null) limites.push(rampa);
  const conta = numero(cfg?.limite_conta?.por_dia);
  if (conta !== null) limites.push(Math.max(0, conta - (numero(cfg?.cota_clinica?.por_dia) || 0)));
  return limites.length ? Math.min(...limites) : Infinity;
}

/** Quanto ainda pode ser gasto com a Meta hoje: por_dia − max(reserva da IA, gasto real da IA). */
export function tetoMeta(orcamento, gastoIa) {
  const porDia = numero(orcamento?.por_dia_brl);
  if (porDia === null) return Infinity;
  return porDia - Math.max(numero(orcamento?.reserva_ia_brl) || 0, Number(gastoIa) || 0);
}

export function precoDoDisparo(disparo, cfg, templates) {
  return crm.precoEstimado(disparo, cfg, templates);
}

/** Ordem de envio: agendado_para, prioridade, horario_sugerido. */
export function compararDisparos(a, b) {
  return String(a.agendado_para).localeCompare(String(b.agendado_para))
    || (Number(a.prioridade ?? 5) - Number(b.prioridade ?? 5))
    || String(a.horario_sugerido || '99').localeCompare(String(b.horario_sugerido || '99'));
}

// ── Banco ──────────────────────────────────────────────────────────────────────────────

/** Lê todas as linhas paginando (o PostgREST devolve no máximo 1000 por vez). */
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

/** Enviados hoje (exceto falhas) e o custo estimado deles. */
export async function enviadosHoje(hoje) {
  const linhas = await todas(() => supabase.from('crm_disparos').select('id, status, custo_estimado')
    .gte('enviado_em', crm.inicioDoDiaISO(hoje)).order('id'));
  const validas = linhas.filter(d => !['falhou', 'pendente', 'enviando'].includes(d.status));
  return { enviados: validas.length, gastoMeta: validas.reduce((s, d) => s + (Number(d.custo_estimado) || 0), 0) };
}

/** Gasto de IA do dia (crm_custos_ia). Sem a tabela, 0 (a reserva cobre). */
export async function gastoIaHoje(hoje) {
  try {
    const linhas = await todas(() => supabase.from('crm_custos_ia').select('id, custo_brl').eq('data', hoje).order('id'));
    return linhas.reduce((s, r) => s + (Number(r.custo_brl) || 0), 0);
  } catch {
    return 0;
  }
}

async function marcar(d, status, motivo, extra = {}) {
  await supabase.from('crm_disparos').update({ status, motivo_status: motivo, ...extra }).eq('id', d.id).eq('status', d.status || 'pendente');
}

/** Vagas livres na semana, com cache por médico/semana dentro da rodada. */
function criarCacheVagas(hoje) {
  const vagas = new Map();
  const medicos = new Map();
  return {
    async doctorId(d) {
      if (d.doctor_id) return d.doctor_id;
      if (!d.profissional_ofertado) return null;
      if (!medicos.has(d.profissional_ofertado)) {
        let m = null;
        try { m = await resolverMedicoPorNome(d.profissional_ofertado); } catch { /* sem médico: regra não se aplica */ }
        medicos.set(d.profissional_ofertado, m?.id || null);
      }
      return medicos.get(d.profissional_ofertado);
    },
    async vagas(doctorId, inicio, fim) {
      const k = `${doctorId}|${inicio}|${fim}`;
      if (!vagas.has(k)) vagas.set(k, await contarVagasLivres(doctorId, inicio, fim, { hoje }));
      return vagas.get(k);
    },
  };
}

/**
 * Regra das vagas: oferta com profissional e semana-alvo só sai se a semana ainda tem pelo
 * menos crm_config.vagas_minimas horários livres. → 'ok' | { status, motivo }
 */
async function checarVagas(d, cfg, hoje, cache) {
  if (!d.semana_inicio || !d.semana_fim) return 'ok';
  const doctorId = await cache.doctorId(d);
  if (!doctorId) return 'ok';
  if (d.semana_fim < hoje) return { status: 'cancelado', motivo: 'semana ofertada já passou' };
  const minimas = numero(cfg?.vagas_minimas?.por_semana) ?? 3;
  const livres = await cache.vagas(doctorId, d.semana_inicio, d.semana_fim);
  return livres < minimas ? { status: 'pausado', motivo: 'agenda cheia' } : 'ok';
}

/** Decide o que fazer com um disparo: 'enviar' | 'esperar' | { status, motivo }. */
async function avaliar(d, contato, ctx) {
  if (!contato) return { status: 'falhou', motivo: 'contato não encontrado' };
  const marketing = crm.categoriaDoTemplate(d.template_nome, ctx.templates) === 'MARKETING';
  const bloqueio = ctx.optOut.get(contato.telefone);
  // Lista de bloqueio vale para marketing; número errado bloqueia qualquer mensagem.
  if (bloqueio && (marketing || bloqueio.origem === 'numero_errado')) return { status: 'opt_out', motivo: `opt-out (${bloqueio.origem})` };
  if (marketing && ETAPAS_SEM_MARKETING.has(contato.etapa)) return { status: 'cancelado', motivo: `contato na etapa ${contato.etapa}` };

  if (d.depende_de) {
    const { data: pai } = await supabase.from('crm_disparos').select('id, status, enviado_em, respondido_em').eq('id', d.depende_de).maybeSingle();
    if (pai) {
      if (pai.status === 'respondido' || pai.respondido_em) return { status: 'cancelado', motivo: 'disparo anterior respondido' };
      if (pai.status === 'opt_out') return { status: 'opt_out', motivo: 'opt-out' };
      if (['cancelado', 'falhou'].includes(pai.status)) return { status: 'cancelado', motivo: 'disparo anterior não foi enviado' };
      if (!pai.enviado_em || ctx.agora.getTime() - new Date(pai.enviado_em).getTime() < 7 * DIA_MS) return 'esperar';
    }
  }

  const vagas = await checarVagas(d, ctx.cfg, ctx.hoje, ctx.cacheVagas);
  return vagas === 'ok' ? 'enviar' : vagas;
}

/** Candidatos da fila já filtrados por pausas, campanhas e ondas (ordem de envio). */
async function buscarCandidatos(cfg, t, quantos, contatoIds = null) {
  const pausas = cfg.pausas || {};
  const trilhasPausadas = new Set(pausas.trilhas || []);
  const profsPausados = new Set((pausas.profissionais || []).map(crm.normalizarTexto));
  const ondas = Array.isArray(cfg.ondas_liberadas) ? new Set(cfg.ondas_liberadas) : null;
  const { data: campanhas } = await supabase.from('crm_campanhas').select('id, status');
  const campanhasParadas = new Set((campanhas || []).filter(c => c.status && c.status !== 'ativa').map(c => c.id));
  const respeitarHorario = !!cfg.velocidade?.respeitar_horario_sugerido;

  const out = [];
  const pagina = 500;
  for (let i = 0; i < 20 && out.length < quantos; i++) {
    let q = supabase.from('crm_disparos').select('*');
    if (contatoIds) q = q.in('contato_id', contatoIds); // rodada isolada do E2E
    const { data, error } = await q
      .eq('status', 'pendente')
      .lte('agendado_para', t.data)
      .order('agendado_para', { ascending: true })
      .order('prioridade', { ascending: true })
      .order('horario_sugerido', { ascending: true, nullsFirst: false })
      .range(i * pagina, (i + 1) * pagina - 1);
    if (error) throw error;
    for (const d of data || []) {
      if (trilhasPausadas.has(d.trilha)) continue;
      if (d.profissional_ofertado && profsPausados.has(crm.normalizarTexto(d.profissional_ofertado))) continue;
      if (d.campanha_id && campanhasParadas.has(d.campanha_id)) continue;
      // Disparos operacionais (FUP/FALTA sem onda) não dependem das ondas liberadas.
      if (ondas && d.onda && !ondas.has(d.onda)) continue;
      if (respeitarHorario && d.agendado_para === t.data && d.horario_sugerido && paraMin(d.horario_sugerido) > t.minutos) continue;
      out.push(d);
      if (out.length >= quantos) break;
    }
    if (!data || data.length < pagina) break;
  }
  return out.sort(compararDisparos);
}

async function carregarContatos(ids) {
  const mapa = new Map();
  const unicos = [...new Set(ids)];
  for (let i = 0; i < unicos.length; i += 200) {
    const { data } = await supabase.from('crm_contatos').select('*').in('id', unicos.slice(i, i + 200));
    for (const c of data || []) mapa.set(c.id, c);
  }
  return mapa;
}

async function carregarOptOuts(telefones) {
  const mapa = new Map();
  const unicos = [...new Set(telefones.filter(Boolean))];
  for (let i = 0; i < unicos.length; i += 200) {
    const { data } = await supabase.from('crm_opt_out').select('telefone, origem').in('telefone', unicos.slice(i, i + 200));
    for (const o of data || []) mapa.set(o.telefone, o);
  }
  return mapa;
}

/**
 * Chegou sinal da Meta para um disparo preso em 'enviando'? wa_message_id gravado (pelo envio ou
 * pelo status do webhook, ver crm.atualizarStatusDisparos) ou evento de disparo/entrega/leitura.
 */
async function chegouStatusDaMeta(d) {
  if (d.wa_message_id) return true;
  const { data } = await supabase.from('crm_eventos').select('id').eq('disparo_id', d.id)
    .in('tipo', ['disparo', 'entregue', 'lido', 'resposta']).limit(1);
  return !!data?.length;
}

/**
 * Disparos presos em 'enviando' (processo caiu no meio do envio). Se chegou status da Meta para
 * eles, a mensagem saiu: viram 'enviado' (com custo). Senão, 'falhou' para conferência manual.
 */
export async function recuperarTravados(agora, cfg) {
  const { data } = await supabase.from('crm_disparos').select('*').eq('status', 'enviando');
  const travados = (data || []).filter(d => agora.getTime() - (crm.enviandoDesde(d) || 0) > TRAVADO_MS);
  if (!travados.length) return { enviados: 0, falhas: 0 };
  const templates = await crm.carregarTemplates();
  const r = { enviados: 0, falhas: 0 };
  for (const d of travados) {
    if (await chegouStatusDaMeta(d)) {
      const desde = crm.enviandoDesde(d);
      await marcar(d, 'enviado', 'envio confirmado pelo status da Meta (processo interrompido no meio do envio)', {
        enviado_em: d.enviado_em || new Date(desde || agora.getTime()).toISOString(),
        custo_estimado: d.custo_estimado ?? precoDoDisparo(d, cfg, templates),
      });
      try {
        const { data: c } = await supabase.from('crm_contatos').select('*').eq('id', d.contato_id).maybeSingle();
        if (c) {
          await supabase.from('crm_contatos').update({ trilha_atual: d.trilha, updated_at: new Date().toISOString() }).eq('id', c.id);
          await crm.mudarEtapa(c, 'enviado', { de: ['na_fila', 'pausado'] });
        }
      } catch (err) { console.error('[crm-disparo] envio confirmado, mas falhou ao atualizar o contato:', err.message); }
      r.enviados++;
    } else {
      await marcar(d, 'falhou', 'interrompido durante o envio (conferir na conversa antes de retomar)');
      r.falhas++;
    }
  }
  console.log(`[crm-disparo] presos em 'enviando': ${r.enviados} confirmado(s) pela Meta, ${r.falhas} marcado(s) como falha`);
  return r;
}

/**
 * Pausados pela qualidade amarela cuja trilha a gestão já tirou da pausa: voltam para a fila
 * (a pausa da API do site só libera os de 'pausa manual').
 */
export async function liberarPausadosQualidade(cfg) {
  const ainda = (cfg?.pausas?.trilhas || []).filter(Boolean);
  let q = supabase.from('crm_disparos').update({ status: 'pendente', motivo_status: null })
    .eq('status', 'pausado').in('motivo_status', crm.MOTIVOS_QUALIDADE);
  if (ainda.length) q = q.not('trilha', 'in', `(${ainda.map(t => `"${String(t).replace(/"/g, '')}"`).join(',')})`);
  const { data, error } = await q.select('id');
  if (error) throw error;
  if (data?.length) console.log(`[crm-disparo] ${data.length} disparo(s) pausado(s) por qualidade voltaram para a fila (trilha liberada)`);
  return data?.length || 0;
}

/** Pausados por agenda cheia: se abriu vaga e a semana ainda serve, voltam para a fila. */
export async function reavaliarPausados(cfg, hoje) {
  const pausados = await todas(() => supabase.from('crm_disparos').select('*')
    .eq('status', 'pausado').eq('motivo_status', 'agenda cheia').order('id'));
  const cache = criarCacheVagas(hoje);
  let voltaram = 0;
  for (const d of pausados) {
    const r = await checarVagas(d, cfg, hoje, cache);
    if (r === 'ok') { await marcar(d, 'pendente', null); voltaram++; }
    else if (r.status === 'cancelado') await marcar(d, 'cancelado', r.motivo);
  }
  return voltaram;
}

// ── Rodada ─────────────────────────────────────────────────────────────────────────────

let emAndamento = false;
let ultimaReavaliacao = 0;

/**
 * Uma rodada do disparador. deps (para os testes): agora(), esperar(ms), enviar(...).
 * → { motivo?, enviados, ... }
 */
export async function rodadaDisparador(deps = {}) {
  if (!crmAtivo()) return { motivo: 'crm desligado', enviados: 0 };
  if (emAndamento) return { motivo: 'rodada anterior em andamento', enviados: 0 };
  emAndamento = true;
  try {
    return await rodada(deps);
  } finally {
    emAndamento = false;
  }
}

/**
 * sandbox (só E2E, só com WABA_DRY_RUN=1): { config, contatoIds } — rodada isolada no banco real:
 * a config do banco é sobrescrita em memória pelas chaves de `config` (ex.: pausa geral desligada
 * só neste processo), só entram os disparos dos contatos de teste e a manutenção da fila real
 * (travados, pausados por qualidade/agenda) não roda.
 */
async function rodada({ agora = () => new Date(), esperar = (ms) => new Promise(r => setTimeout(r, ms)), enviar = sendTemplate, sandbox = null } = {}) {
  if (sandbox && !dryRun()) throw new Error('rodada isolada (sandbox) só com WABA_DRY_RUN=1');
  if (sandbox && !(Array.isArray(sandbox.contatoIds) && sandbox.contatoIds.length)) throw new Error('rodada isolada (sandbox) exige contatoIds');
  const agoraData = agora();
  const t = crm.agoraBRT(agoraData);
  const cfg = { ...(await crm.carregarConfig()), ...(sandbox?.config || {}) };

  if (!sandbox) {
    await recuperarTravados(agoraData, cfg);
    try { await liberarPausadosQualidade(cfg); } catch (err) { console.error('[crm-disparo] erro ao liberar pausados por qualidade:', err.message); }
    if (agoraData.getTime() - ultimaReavaliacao >= REAVALIAR_MS) {
      ultimaReavaliacao = agoraData.getTime();
      const voltaram = await reavaliarPausados(cfg, t.data);
      if (voltaram) console.log(`[crm-disparo] ${voltaram} disparo(s) pausado(s) por agenda cheia voltaram para a fila`);
    }
  }

  if (!dentroDoHorario(cfg.horario, t)) return { motivo: ehFeriado(t.data) ? 'feriado' : 'fora do horário', enviados: 0 };
  if (cfg.pausas?.global) return { motivo: 'pausa global', enviados: 0 };

  const { enviados: jaEnviados, gastoMeta: gastoInicial } = await enviadosHoje(t.data);
  const gastoIa = await gastoIaHoje(t.data);
  const limite = limiteDoDia(cfg, t.data);
  const restante = limite - jaEnviados;
  const teto = tetoMeta(cfg.orcamento, gastoIa);
  if (restante <= 0) return { motivo: 'limite do dia', enviados: 0 };
  if (gastoInicial >= teto) return { motivo: 'teto de gasto', enviados: 0 };

  const porSegundo = Math.max(1, numero(cfg.velocidade?.por_segundo) || 10);
  const quantos = Math.min(restante, porSegundo * 50, 1000); // cabe em menos de 1 minuto
  const candidatos = await buscarCandidatos(cfg, t, quantos, sandbox ? sandbox.contatoIds : null);
  if (!candidatos.length) return { motivo: 'fila vazia', enviados: 0 };

  const templates = await crm.carregarTemplates();
  const contatos = await carregarContatos(candidatos.map(d => d.contato_id));
  const optOut = await carregarOptOuts([...contatos.values()].map(c => c.telefone));
  const ctx = { cfg, hoje: t.data, agora: agoraData, templates, optOut, cacheVagas: criarCacheVagas(t.data) };

  let gastoMeta = gastoInicial;
  let enviados = 0;
  let pararPorGasto = false;
  const resumo = { enviados: 0, falhas: 0, adiados: 0, pulados: 0 };

  for (const d of candidatos) {
    if (enviados >= restante) break;
    const preco = precoDoDisparo(d, cfg, templates);
    if (gastoMeta + preco > teto + 1e-9) { pararPorGasto = true; continue; } // um utility mais barato ainda pode caber

    const contato = contatos.get(d.contato_id);
    const decisao = await avaliar(d, contato, ctx);
    if (decisao === 'esperar') { resumo.pulados++; continue; }
    if (decisao !== 'enviar') { await marcar(d, decisao.status, decisao.motivo); resumo.pulados++; continue; }

    // Reserva atômica: só um processo/rodada consegue passar de 'pendente' para 'enviando'.
    const { data: reservado } = await supabase.from('crm_disparos')
      .update({ status: 'enviando', motivo_status: `enviando desde ${agora().toISOString()}`, tentativas: (d.tentativas || 0) + 1 })
      .eq('id', d.id).eq('status', 'pendente').select('id');
    if (!reservado?.length) continue;

    try {
      const r = await enviar(contato.telefone, d.template_nome, d.variaveis || [], { numero: 'crm', idioma: d.template_idioma || 'pt_BR' });
      const waId = r?.messages?.[0]?.id || null;
      await supabase.from('crm_disparos').update({
        status: 'enviado', wa_message_id: waId, enviado_em: agora().toISOString(), custo_estimado: preco, motivo_status: null,
      }).eq('id', d.id).eq('status', 'enviando');
      gastoMeta += preco;
      enviados++;
      resumo.enviados++;
      try {
        await supabase.from('crm_contatos').update({ trilha_atual: d.trilha, updated_at: new Date().toISOString(), ...(contato.campanha_id ? {} : { campanha_id: d.campanha_id || null }) }).eq('id', contato.id);
        await crm.mudarEtapa(contato, 'enviado', { de: ['na_fila', 'pausado'] });
        await crm.registrarEvento(contato.id, 'disparo', `Enviada ${d.trilha} (${d.template_nome})`, { variante: d.variante || null, onda: d.onda || null }, d.id);
      } catch (err) { console.error('[crm-disparo] envio ok, mas falhou ao registrar no contato:', err.message); }
    } catch (err) {
      const e = err.response?.data?.error;
      const code = Number(e?.code);
      if (code === crm.ERRO_LIMITE_MARKETING) {
        await supabase.from('crm_disparos').update({
          status: 'pendente', agendado_para: crm.somarDias(t.data, 3),
          motivo_status: 'limite de marketing por pessoa (131049): nova tentativa em 3 dias',
        }).eq('id', d.id);
        resumo.adiados++;
      } else if (ERROS_TEMPORARIOS.has(code)) {
        await supabase.from('crm_disparos').update({ status: 'pendente', motivo_status: `Meta recusou temporariamente (${code}): ${e?.message || ''}`.slice(0, 300) }).eq('id', d.id);
        console.error(`[crm-disparo] Meta recusou (${code}); rodada encerrada para tentar mais tarde`);
        resumo.adiados++;
        break;
      } else {
        const motivo = e ? `${e.code}: ${e.error_data?.details || e.message || e.title || 'erro da Meta'}` : `sem resposta da Meta: ${err.message}`;
        await supabase.from('crm_disparos').update({ status: 'falhou', motivo_status: motivo.slice(0, 300) }).eq('id', d.id);
        try { await crm.registrarEvento(contato.id, 'falhou', `Falha no envio: ${motivo}`, { code: e?.code || null }, d.id); } catch { /* segue */ }
        resumo.falhas++;
      }
    }
    await esperar(1000 / porSegundo);
  }

  if (resumo.enviados || resumo.falhas || resumo.adiados) {
    console.log(`[crm-disparo] ${resumo.enviados} enviados, ${resumo.falhas} falhas, ${resumo.adiados} adiados, ${resumo.pulados} pulados — gasto Meta hoje R$ ${gastoMeta.toFixed(2)} (teto R$ ${Number.isFinite(teto) ? teto.toFixed(2) : '∞'})`);
  }
  return { ...resumo, motivo: pararPorGasto ? 'teto de gasto' : undefined, gastoMeta };
}

export function initCrmDispatcherJob() {
  cron.schedule('* * * * *', () => {
    rodadaDisparador().catch(err => console.error('[crm-disparo] erro na rodada:', err.message));
  }, { timezone: 'America/Sao_Paulo' });
  console.log('[crm-disparo] disparador do CRM registrado (a cada minuto)');
}

/** Só para os testes. */
export function __resetDisparador() {
  emAndamento = false;
  ultimaReavaliacao = 0;
}
