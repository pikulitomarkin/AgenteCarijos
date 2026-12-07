/**
 * CRM Carijós — regras do lado do agente de WhatsApp (contrato: docs/crm/CONTRATO.md).
 *
 * Tudo aqui só roda com o CRM ligado (WABA_PHONE_NUMBER_ID_CRM definido); quem chama confere
 * crmAtivo(). Erros nunca podem derrubar o atendimento normal: quem chama trata com try/catch.
 */
import { readFileSync } from 'node:fs';
import { supabase } from './supabase.js';
import { phoneVariants, canonicalLocal } from './phone.js';

const DIA_MS = 24 * 60 * 60 * 1000;

// ── Datas em Brasília ──────────────────────────────────────────────────────────────────
// BH não tem horário de verão desde 2019: UTC−3 fixo.

/** { data:'YYYY-MM-DD', minutos, diaSemana (0=domingo) } no fuso de Brasília. */
export function agoraBRT(agora = new Date()) {
  const data = agora.toLocaleDateString('sv-SE', { timeZone: 'America/Sao_Paulo' });
  const [h, m] = agora.toLocaleTimeString('en-GB', { timeZone: 'America/Sao_Paulo', hour: '2-digit', minute: '2-digit' }).split(':').map(Number);
  const [y, mo, d] = data.split('-').map(Number);
  return { data, minutos: (h % 24) * 60 + m, diaSemana: new Date(Date.UTC(y, mo - 1, d)).getUTCDay() };
}

/** Início do dia (00:00 de Brasília) em ISO UTC. */
export function inicioDoDiaISO(dataISO) {
  return new Date(`${dataISO}T00:00:00-03:00`).toISOString();
}

export function somarDias(dataISO, dias) {
  const [y, m, d] = dataISO.split('-').map(Number);
  return new Date(Date.UTC(y, m - 1, d + dias)).toISOString().slice(0, 10);
}

/** Segunda e sábado da semana de uma data. */
export function semanaDe(dataISO) {
  const [y, m, d] = dataISO.split('-').map(Number);
  const dow = new Date(Date.UTC(y, m - 1, d)).getUTCDay();
  const seg = somarDias(dataISO, dow === 0 ? -6 : 1 - dow);
  return { inicio: seg, fim: somarDias(seg, 5) };
}

export function ddmm(dataISO) {
  const [, m, d] = String(dataISO).split('-');
  return `${d}/${m}`;
}

// ── Telefone e textos ──────────────────────────────────────────────────────────────────

/** Formato do crm_contatos.telefone / crm_opt_out.telefone: 55 + DDD + número (13 dígitos). */
export function telefoneCanonico(phone) {
  const l = canonicalLocal(phone);
  return l ? `55${l}` : '';
}

/** Minúsculas, sem acento, sem pontuação/emoji e com espaços simples. */
export function normalizarTexto(t) {
  return String(t || '').normalize('NFKD').replace(/[̀-ͯ]/g, '')
    .toLowerCase().replace(/[^\p{L}\p{N}\s]/gu, ' ').replace(/\s+/g, ' ').trim();
}

/** "SAIR" sozinho (sem acento/caixa/pontuação) = descadastro. */
export function ehSair(texto) {
  return normalizarTexto(texto) === 'sair';
}

/**
 * Botão de resposta rápida de template (payload = texto do botão) ou de mensagem interativa.
 * → 'parar' | 'numero_errado' | null (demais botões viram mensagem normal para o agente).
 */
export function classificarBotao(msg) {
  const raw = msg?.type === 'button' ? (msg.button?.payload || msg.button?.text)
    : msg?.type === 'interactive' ? (msg.interactive?.button_reply?.title || msg.interactive?.button_reply?.id)
    : null;
  const t = normalizarTexto(raw);
  if (!t) return null;
  if (t === 'parar mensagens' || t === 'parar') return 'parar';
  if (t === 'nao sou essa pessoa') return 'numero_errado';
  return null;
}

/** Texto visível de um botão (para virar mensagem normal do agente). */
export function textoDoBotao(msg) {
  if (msg?.type === 'button') return msg.button?.text || msg.button?.payload || null;
  if (msg?.type === 'interactive' && msg.interactive?.type === 'button_reply') return msg.interactive.button_reply?.title || msg.interactive.button_reply?.id || null;
  return null;
}

// ── Templates (corpo para renderizar o texto e categoria para o preço) ─────────────────

const UTILITY_PADRAO = new Set(['crm_reagendar_falta', 'crm_retomar_atendimento']);
let templatesCache = { at: 0, mapa: null };

function templatesDoArquivo() {
  try {
    const arr = JSON.parse(readFileSync(new URL('../data/crm_templates.json', import.meta.url), 'utf8'));
    const lista = Array.isArray(arr) ? arr : (arr.templates || []);
    return lista.map(t => ({ nome: t.nome || t.name, categoria: t.categoria || t.category, corpo: t.corpo || t.body || null }));
  } catch { return []; }
}

/** nome → { categoria, corpo }: banco (crm_templates) com o JSON da Parte D como reserva. */
export async function carregarTemplates() {
  if (Date.now() - templatesCache.at < 10 * 60 * 1000 && templatesCache.mapa) return templatesCache.mapa;
  const mapa = new Map();
  for (const t of templatesDoArquivo()) if (t.nome) mapa.set(t.nome, t);
  try {
    const { data } = await supabase.from('crm_templates').select('nome, categoria, corpo, status');
    for (const t of data || []) mapa.set(t.nome, { ...(mapa.get(t.nome) || {}), ...Object.fromEntries(Object.entries(t).filter(([, v]) => v != null)) });
  } catch { /* só o arquivo */ }
  templatesCache = { at: Date.now(), mapa };
  return mapa;
}

export function categoriaDoTemplate(nome, mapa) {
  const cat = String(mapa?.get(nome)?.categoria || '').toUpperCase();
  if (cat) return cat === 'UTILITY' ? 'UTILITY' : 'MARKETING';
  return UTILITY_PADRAO.has(nome) ? 'UTILITY' : 'MARKETING';
}

/** Substitui {{1}}, {{2}}... pelas variáveis. */
export function renderizar(corpo, variaveis = []) {
  if (!corpo) return null;
  return corpo.replace(/\{\{(\d+)\}\}/g, (_, n) => String(variaveis[Number(n) - 1] ?? ''));
}

// ── Config ─────────────────────────────────────────────────────────────────────────────

export const CONFIG_PADRAO = {
  horario: { dias_uteis: ['08:00', '18:00'], sabado: ['08:00', '12:00'], domingo: null },
  cota_clinica: { por_dia: 1500 },
  limite_conta: { por_dia: null },
  rampa: {},
  pausas: { global: false, trilhas: [], profissionais: [] },
  vagas_minimas: { por_semana: 3 },
  velocidade: { por_segundo: 10 },
  orcamento: { por_dia_brl: 500, reserva_ia_brl: 80, preco_marketing_brl: 0.344, preco_utility_brl: 0.037 },
  ondas_liberadas: null, // null = chave ausente → não filtra por onda
  qualidade_pausa_trilhas: ['C2', 'C1'], // trilhas pausadas quando a qualidade do número do CRM fica amarela
};

/** Motivos gravados em crm_disparos.motivo_status pela pausa automática de qualidade. */
export const MOTIVO_QUALIDADE_AMARELA = 'qualidade amarela';
export const MOTIVOS_QUALIDADE = [MOTIVO_QUALIDADE_AMARELA, 'qualidade']; // 'qualidade' = versão anterior

/** Lista de trilhas de crm_config.qualidade_pausa_trilhas (valor inválido → padrão ["C2","C1"]). */
export function trilhasPausaQualidade(cfg) {
  const v = cfg?.qualidade_pausa_trilhas;
  const lista = Array.isArray(v) ? v : Array.isArray(v?.trilhas) ? v.trilhas : null;
  if (!lista) return [...CONFIG_PADRAO.qualidade_pausa_trilhas];
  return [...new Set(lista.map(t => String(t || '').trim()).filter(Boolean))];
}

/**
 * Preço estimado (R$) de um disparo pela categoria do template e crm_config.orcamento.
 * Usado pelo disparador e quando um envio interrompido é confirmado pelo status da Meta.
 */
export function precoEstimado(disparo, cfg, templates) {
  const o = cfg?.orcamento || {};
  const n = (v) => (v === null || v === undefined || v === '' || !Number.isFinite(Number(v)) ? null : Number(v));
  return categoriaDoTemplate(disparo?.template_nome, templates) === 'UTILITY' ? (n(o.preco_utility_brl) ?? 0) : (n(o.preco_marketing_brl) ?? 0);
}

export async function carregarConfig() {
  const cfg = structuredClone(CONFIG_PADRAO);
  const { data, error } = await supabase.from('crm_config').select('chave, valor');
  if (error) throw error;
  for (const r of data || []) {
    if (r.valor && typeof r.valor === 'object' && !Array.isArray(r.valor) && cfg[r.chave] && typeof cfg[r.chave] === 'object' && !Array.isArray(cfg[r.chave])) {
      cfg[r.chave] = { ...cfg[r.chave], ...r.valor };
    } else {
      cfg[r.chave] = r.valor;
    }
  }
  return cfg;
}

export async function salvarConfig(chave, valor) {
  return supabase.from('crm_config').upsert({ chave, valor, atualizado_em: new Date().toISOString() }, { onConflict: 'chave' });
}

// ── Contato, eventos e etapas ──────────────────────────────────────────────────────────

export async function buscarContato(phone) {
  const variantes = phoneVariants(phone);
  if (!variantes.length) return null;
  const { data } = await supabase.from('crm_contatos').select('*').in('telefone', variantes).limit(1);
  return data?.[0] || null;
}

export async function registrarEvento(contatoId, tipo, descricao, dados = {}, disparoId = null) {
  if (!contatoId) return;
  await supabase.from('crm_eventos').insert({
    contato_id: contatoId, disparo_id: disparoId, tipo, descricao, dados, autor_nome: 'Agente IA',
  });
}

/** Muda a etapa do contato (com evento). `de` limita a partir de quais etapas pode mudar. */
export async function mudarEtapa(contato, etapa, { de = null, motivo = null, extra = {}, descricao = null } = {}) {
  if (!contato) return false;
  if (de && !de.includes(contato.etapa)) return false;
  if (contato.etapa === etapa && !Object.keys(extra).length) return false;
  const agora = new Date().toISOString();
  const campos = { ...extra, updated_at: agora };
  if (contato.etapa !== etapa) { campos.etapa = etapa; campos.etapa_desde = agora; }
  if (motivo) campos.motivo_perda = motivo;
  let q = supabase.from('crm_contatos').update(campos).eq('id', contato.id);
  if (de) q = q.in('etapa', de); // não sobrescreve uma mudança feita ao mesmo tempo pela equipe
  const { data, error } = await q.select('id');
  if (error || !data?.length) return false;
  if (contato.etapa !== etapa) {
    await registrarEvento(contato.id, 'etapa', descricao || `Etapa: ${contato.etapa} → ${etapa}${motivo ? ` (${motivo})` : ''}`, { de: contato.etapa, para: etapa, motivo });
  }
  Object.assign(contato, campos);
  return true;
}

// ── Opt-out ────────────────────────────────────────────────────────────────────────────

export const RESPOSTA_OPT_OUT = 'Pronto! Você não vai mais receber nossas mensagens de campanha. Os lembretes das consultas que você marcar continuam chegando normalmente. Se precisar, é só chamar por aqui. 😊';
export const RESPOSTA_NUMERO_ERRADO = 'Obrigada por avisar e desculpe o engano! Vamos corrigir o nosso cadastro e não enviaremos mais mensagens para este número. 😊';

/** Está na lista de bloqueio de marketing? → linha do crm_opt_out ou null. */
export async function buscarOptOut(phone) {
  const { data } = await supabase.from('crm_opt_out').select('*').in('telefone', phoneVariants(phone)).limit(1);
  return data?.[0] || null;
}

/**
 * Coloca o telefone na lista de bloqueio (vale para os dois números), cancela os disparos
 * pendentes e leva o contato para 'perdido'. origem: 'sair' | 'botao' | 'numero_errado' | 'manual'.
 */
export async function registrarOptOut(phone, origem, observacao = null) {
  const telefone = telefoneCanonico(phone);
  await supabase.from('crm_opt_out').upsert({ telefone, origem, observacao }, { onConflict: 'telefone' });
  const contato = await buscarContato(phone);
  if (!contato) return { contato: null, cancelados: 0 };
  const motivo = origem === 'numero_errado' ? 'numero_errado' : 'opt_out';
  const { data: cancelados } = await supabase.from('crm_disparos')
    .update({ status: 'opt_out', motivo_status: motivo === 'numero_errado' ? 'número errado' : `opt-out (${origem})` })
    .eq('contato_id', contato.id)
    .in('status', ['pendente', 'pausado'])
    .select('id');
  await registrarEvento(contato.id, 'opt_out',
    motivo === 'numero_errado' ? 'Informou que o número não é desta pessoa' : `Pediu para não receber mais mensagens (${origem})`,
    { origem, observacao, disparos_cancelados: cancelados?.length || 0 });
  await mudarEtapa(contato, 'perdido', { motivo });
  return { contato, cancelados: cancelados?.length || 0 };
}

// ── Status da Meta e respostas ─────────────────────────────────────────────────────────

const ORDEM_STATUS = { pendente: 0, enviando: 0, enviado: 1, entregue: 2, lido: 3, respondido: 4 };

/** Quando o disparo entrou em 'enviando' (motivo_status "enviando desde <ISO>") em ms, ou null. */
export function enviandoDesde(d) {
  const m = /^enviando desde (.+)$/.exec(d?.motivo_status || '');
  const t = m ? new Date(m[1]).getTime() : NaN;
  return Number.isFinite(t) ? t : null;
}

// Categorias de cobrança de template; 'service' = mensagem livre dentro da janela (resposta do agente).
const CATEGORIAS_TEMPLATE = new Set(['marketing', 'marketing_lite', 'utility', 'authentication']);

/**
 * Status da Meta para um wa_message_id que nenhum disparo tem: pode ser o de um disparo cujo
 * processo caiu entre o envio e a gravação do id (ficou 'enviando' sem wa_message_id). Só no
 * número do CRM, só se o destinatário tem exatamente um disparo nessa situação, o status é
 * de template (ou sem categoria) e não é anterior à reserva. Adota: grava o wa_message_id.
 */
async function adotarEnvioInterrompido(s, em) {
  if (!s.recipient_id) return null;
  const categoria = String(s.pricing?.category || s.conversation?.origin?.type || '').toLowerCase();
  if (categoria && !CATEGORIAS_TEMPLATE.has(categoria)) return null;
  const contato = await buscarContato(s.recipient_id);
  if (!contato) return null;
  const { data } = await supabase.from('crm_disparos').select('*').eq('contato_id', contato.id).eq('status', 'enviando').is('wa_message_id', null);
  const candidatos = (data || []).filter(d => { const desde = enviandoDesde(d); return !desde || new Date(em).getTime() >= desde - 60 * 1000; });
  if (candidatos.length !== 1) return null;
  const d = candidatos[0];
  const campos = { wa_message_id: s.id };
  if (s.status !== 'failed') {
    campos.enviado_em = d.enviado_em || em;
    if (d.custo_estimado == null) {
      try { campos.custo_estimado = precoEstimado(d, await carregarConfig(), await carregarTemplates()); } catch { /* sem config: fica sem custo */ }
    }
  }
  const { data: ok } = await supabase.from('crm_disparos').update(campos).eq('id', d.id).eq('status', 'enviando').is('wa_message_id', null).select('id');
  if (!ok?.length) return null;
  Object.assign(d, campos);
  await registrarEvento(contato.id, s.status === 'failed' ? 'sistema' : 'disparo',
    `Envio ${d.trilha} (${d.template_nome}) confirmado pelo status da Meta depois de uma interrupção`, { wa_message_id: s.id }, d.id);
  if (s.status !== 'failed') {
    await supabase.from('crm_contatos').update({ trilha_atual: d.trilha, updated_at: new Date().toISOString() }).eq('id', contato.id);
  }
  console.warn(`[crm] disparo ${d.id} preso em 'enviando' adotou o status da Meta (${s.status})`);
  return d;
}
export const ERRO_LIMITE_MARKETING = 131049; // limite de marketing por pessoa (a Meta segura a mensagem)

/**
 * Atualiza crm_disparos pelos status do webhook (sent/delivered/read/failed).
 * opts.canal: número que recebeu o webhook ('crm' permite adotar um envio interrompido).
 */
export async function atualizarStatusDisparos(statuses, { canal = null } = {}) {
  for (const s of statuses || []) {
    if (!s?.id || !['sent', 'delivered', 'read', 'failed'].includes(s.status)) continue;
    const em = s.timestamp ? new Date(Number(s.timestamp) * 1000).toISOString() : new Date().toISOString();
    let { data: d } = await supabase.from('crm_disparos').select('*').eq('wa_message_id', s.id).maybeSingle();
    if (!d && canal === 'crm') d = await adotarEnvioInterrompido(s, em);
    if (!d) continue;

    if (s.status === 'failed') {
      if (['respondido', 'falhou', 'cancelado', 'opt_out'].includes(d.status)) continue;
      const erro = s.errors?.[0] || {};
      if (Number(erro.code) === ERRO_LIMITE_MARKETING) {
        // A Meta não entregou por limite de marketing para esta pessoa: tenta de novo em 3 dias (sem custo).
        await supabase.from('crm_disparos').update({
          status: 'pendente', agendado_para: somarDias(agoraBRT().data, 3), wa_message_id: null, enviado_em: null,
          custo_estimado: null, motivo_status: 'limite de marketing por pessoa (131049): nova tentativa em 3 dias',
        }).eq('id', d.id);
        await registrarEvento(d.contato_id, 'falhou', 'Meta segurou a mensagem (limite de marketing por pessoa); nova tentativa em 3 dias', { code: erro.code }, d.id);
        continue;
      }
      const motivo = `${erro.code || ''} ${erro.title || erro.message || 'falha na entrega'}`.trim();
      await supabase.from('crm_disparos').update({ status: 'falhou', motivo_status: motivo.slice(0, 300) }).eq('id', d.id);
      await registrarEvento(d.contato_id, 'falhou', `Falha na entrega: ${motivo}`, { code: erro.code }, d.id);
      continue;
    }

    const novo = { sent: 'enviado', delivered: 'entregue', read: 'lido' }[s.status];
    if (!(d.status in ORDEM_STATUS) || ORDEM_STATUS[d.status] >= ORDEM_STATUS[novo]) {
      // Não volta de "lido" para "entregue"; mas guarda o horário se ainda não tinha.
      const campo = { enviado: 'enviado_em', entregue: 'entregue_em', lido: 'lido_em' }[novo];
      if (!d[campo] && d.status in ORDEM_STATUS) await supabase.from('crm_disparos').update({ [campo]: em }).eq('id', d.id);
      continue;
    }
    const campos = { status: novo };
    if (novo === 'enviado' && !d.enviado_em) campos.enviado_em = em;
    if (novo === 'entregue') campos.entregue_em = em;
    if (novo === 'lido') { campos.lido_em = em; if (!d.entregue_em) campos.entregue_em = em; }
    await supabase.from('crm_disparos').update(campos).eq('id', d.id);
    if (novo !== 'enviado') await registrarEvento(d.contato_id, novo, novo === 'entregue' ? 'Mensagem entregue' : 'Mensagem lida', {}, d.id);
    if (novo === 'enviado') {
      const { data: c } = await supabase.from('crm_contatos').select('*').eq('id', d.contato_id).maybeSingle();
      await mudarEtapa(c, 'enviado', { de: ['na_fila'] });
    }
  }
}

/**
 * Mensagem recebida (qualquer número): se houve disparo nos últimos 30 dias, o mais recente
 * vira 'respondido' e o contato vai para 'respondeu'. Sempre atualiza ultima_interacao_em.
 */
export async function registrarResposta(phone, { agora = new Date() } = {}) {
  const contato = await buscarContato(phone);
  if (!contato) return null;
  const desde = new Date(agora.getTime() - 30 * DIA_MS).toISOString();
  const { data: disparos } = await supabase.from('crm_disparos').select('id, status, trilha')
    .eq('contato_id', contato.id)
    .in('status', ['enviado', 'entregue', 'lido'])
    .gte('enviado_em', desde)
    .order('enviado_em', { ascending: false })
    .limit(1);
  const d = disparos?.[0];
  if (d) {
    await supabase.from('crm_disparos').update({ status: 'respondido', respondido_em: agora.toISOString() }).eq('id', d.id).in('status', ['enviado', 'entregue', 'lido']);
    await registrarEvento(contato.id, 'resposta', `Respondeu à mensagem ${d.trilha}`, {}, d.id);
  }
  await supabase.from('crm_contatos').update({ ultima_interacao_em: agora.toISOString(), updated_at: agora.toISOString() }).eq('id', contato.id);
  contato.ultima_interacao_em = agora.toISOString();
  if (d) await mudarEtapa(contato, 'respondeu', { de: ['na_fila', 'enviado', 'sem_resposta', 'pausado'] });
  return { contato, disparo: d || null };
}

// ── Contexto do agente ─────────────────────────────────────────────────────────────────

const TRILHAS_CHECKUP = new Set(['C1', 'C1b', 'C2', 'E1']);
export function ehCheckup(disparo) {
  return TRILHAS_CHECKUP.has(disparo?.trilha) || /checkup|exame_anual/.test(disparo?.template_nome || '');
}

const ETAPAS_SEM_VIP = new Set(['atendente', 'agendado', 'compareceu', 'perdido', 'faltou']);

/**
 * Contexto da oferta do CRM para o prompt. Vale no número do CRM (último disparo enviado) e
 * no número da clínica quando houve disparo do CRM nos últimos 15 dias para o telefone.
 * → { contato, disparo, texto, transferirVip } ou null.
 */
export async function carregarContextoCrm(phone, canal, { agora = new Date() } = {}) {
  const contato = await buscarContato(phone);
  if (!contato) return null;
  const dias = canal === 'crm' ? 30 : 15;
  const { data } = await supabase.from('crm_disparos').select('*')
    .eq('contato_id', contato.id)
    .in('status', ['enviado', 'entregue', 'lido', 'respondido'])
    .gte('enviado_em', new Date(agora.getTime() - dias * DIA_MS).toISOString())
    .order('enviado_em', { ascending: false })
    .limit(1);
  const disparo = data?.[0];
  if (!disparo) return null;
  const hoje = agoraBRT(agora).data;
  return {
    contato,
    disparo,
    texto: montarPromptCrm(contato, disparo, hoje),
    transferirVip: !!contato.passar_humano && !ETAPAS_SEM_VIP.has(contato.etapa),
  };
}

export function montarPromptCrm(contato, disparo, hoje) {
  const enviadoEm = disparo.enviado_em ? new Date(disparo.enviado_em).toLocaleDateString('pt-BR', { timeZone: 'America/Sao_Paulo' }) : 'recentemente';
  const texto = disparo.texto || `(template ${disparo.template_nome} com: ${(disparo.variaveis || []).join(' | ')})`;
  const semana = disparo.semana_inicio && disparo.semana_fim ? `${ddmm(disparo.semana_inicio)} a ${ddmm(disparo.semana_fim)}` : null;
  const semanaPassou = disparo.semana_fim && disparo.semana_fim < hoje;
  const linhas = [
    `\n\nCONTEXTO DO CRM: esta pessoa${contato.primeiro_nome ? ` (${contato.primeiro_nome})` : ''} recebeu da Clínica Carijós, em ${enviadoEm}, esta mensagem de campanha (trilha ${disparo.trilha}, template ${disparo.template_nome}):`,
    `"${texto}"`,
    `Profissional ofertado: ${disparo.profissional_ofertado || 'nenhum específico'}; especialidade: ${disparo.especialidade || 'não informada'}${semana ? `; semana da oferta: ${semana}${semanaPassou ? ' (já passou)' : ''}` : ''}.`,
    'REGRAS PARA ESTA CONVERSA:',
    '- A pessoa está respondendo a essa mensagem: continue a partir dela, sem se reapresentar e sem perguntar "como posso ajudar?". Respostas curtas como "sim", "quero", "pode ser", "ok" ou o botão "Quero agendar" significam interesse em agendar.',
  ];
  if (disparo.profissional_ofertado) {
    const inicio = !disparo.semana_inicio || disparo.semana_inicio < hoje || semanaPassou ? hoje : disparo.semana_inicio;
    linhas.push(`- Para agendar, chame AGORA consultar_horarios_disponiveis com medico_nome "${disparo.profissional_ofertado}" e data_inicio ${inicio}, e ofereça horários reais (no máximo 3). Se a pessoa preferir outro profissional ou outro dia, ou se a agenda dele estiver cheia, ofereça um colega da mesma especialidade (consultar_horarios_disponiveis com a especialidade).`);
  }
  if (ehCheckup(disparo)) {
    linhas.push('- CHECK-UP: a consulta de check-up é com clínico geral. Prefira, nesta ordem de disponibilidade, Dra. Carolina Muzzi, Dra. Bruna Duarte, Dra. Rachel Mattos ou Dr. Viriato: consulte os horários pelo nome de cada um (se algum não aparecer no catálogo, use a especialidade Clínico Geral). Oriente que na consulta o médico avalia e pede os exames necessários; eletrocardiograma, raio-X e exames de laboratório (sangue, urina, fezes) são feitos na clínica por ordem de chegada (orcar_exames informa valor e preparo); para ultrassom, a recepção orienta pelo (31) 3222-1000. Isso não impede de marcar a consulta de check-up por aqui.');
  }
  linhas.push('- Siga as regras normais de marcação (nome completo, convênio ou particular, resumo e confirmação) e marque com marcar_consulta.');
  linhas.push('- Se a pessoa não tiver interesse, agradeça e encerre com cordialidade. Se disser que o número não é dela, peça desculpas e chame registrar_numero_errado. Se pedir para não receber mais mensagens, diga que basta responder SAIR.');
  return linhas.join('\n');
}

// ── Ganchos do agente ──────────────────────────────────────────────────────────────────

/** Depois de marcar_consulta com sucesso: contato do CRM → 'agendado'. */
export async function aoAgendar(phone, consulta) {
  if (!consulta?.id) return;
  const contato = await buscarContato(phone);
  if (!contato || contato.etapa === 'compareceu') return;
  const { data: ult } = await supabase.from('crm_disparos').select('id, ticket')
    .eq('contato_id', contato.id).not('enviado_em', 'is', null)
    .order('enviado_em', { ascending: false }).limit(1);
  const { data: appt } = await supabase.from('appointments').select('consultation_value').eq('id', consulta.id).maybeSingle();
  const valor = appt?.consultation_value ?? ult?.[0]?.ticket ?? null;
  await mudarEtapa(contato, 'agendado', {
    extra: { appointment_id: consulta.id, consulta_data: consulta.date || null, valor_esperado: valor },
    descricao: `Agendou pelo agente: ${consulta.doctor_name || ''} em ${consulta.date || ''} ${String(consulta.time || '').slice(0, 5)}`.trim(),
  });
  await registrarEvento(contato.id, 'agendamento', `Consulta marcada pelo agente (${consulta.doctor_name || ''}, ${consulta.date || ''})`, { appointment_id: consulta.id }, ult?.[0]?.id || null);
  await cancelarPendentesMarketing(contato.id, 'contato já agendou');
}

/** Depois de transferir_atendente: contato do CRM → 'atendente'. */
export async function aoTransferir(phone, motivo) {
  const contato = await buscarContato(phone);
  if (!contato || ['agendado', 'compareceu'].includes(contato.etapa)) return;
  await mudarEtapa(contato, 'atendente', { descricao: `Passado para a equipe: ${motivo || 'atendimento humano'}` });
  await registrarEvento(contato.id, 'atendente', `Transferido para atendente (${motivo || 'pedido'})`);
}

/** Cancela disparos de marketing ainda na fila do contato (ex.: já agendou). */
export async function cancelarPendentesMarketing(contatoId, motivo) {
  await supabase.from('crm_disparos').update({ status: 'cancelado', motivo_status: motivo })
    .eq('contato_id', contatoId).in('status', ['pendente', 'pausado']).neq('trilha', 'FALTA');
}

// ── Template enviado pela equipe (POST /internal/crm/template) ─────────────────────────

/**
 * A atendente retoma o atendimento fora da janela de 24 h com um template (ex.:
 * crm_retomar_atendimento). Confere opt-out para templates de marketing, envia pelo número
 * pedido e grava a mensagem na conversa daquele número (aba Conversas).
 */
export async function enviarTemplateEquipe({ telefone, template_nome, variaveis = [], numero, conversation_id = null, atendente_id = null, atendente_nome = null }, { enviar, crmLigado }) {
  if (!template_nome) return { status: 400, body: { success: false, error: 'Template é obrigatório' } };
  if (!Array.isArray(variaveis)) return { status: 400, body: { success: false, error: 'variaveis deve ser uma lista' } };
  // Conversa indicada pela equipe: define o telefone e o número (canal) quando não vierem no pedido.
  let conv = null;
  if (conversation_id) {
    const { data } = await supabase.from('ai_conversations').select('*').eq('id', conversation_id).maybeSingle();
    if (!data) return { status: 404, body: { success: false, error: 'Conversa não encontrada' } };
    conv = data;
  }
  telefone = telefone || conv?.patient_phone;
  if (!telefone) return { status: 400, body: { success: false, error: 'Telefone é obrigatório' } };
  const canal = (numero || conv?.canal_numero) === 'crm' ? 'crm' : 'clinica';
  if (canal === 'crm' && !crmLigado) return { status: 400, body: { success: false, error: 'O número do CRM não está configurado no agente.' } };
  const templates = await carregarTemplates();
  if (categoriaDoTemplate(template_nome, templates) === 'MARKETING' && await buscarOptOut(telefone)) {
    return { status: 422, body: { success: false, code: 'opt_out', error: 'Este telefone pediu para não receber mensagens de campanha.' } };
  }
  let enviado;
  try {
    enviado = await enviar(telefone, template_nome, variaveis, { numero: canal });
  } catch (err) {
    const e = err.response?.data?.error;
    return { status: 502, body: { success: false, code: 'meta', error: e ? `O WhatsApp recusou o envio (${e.code}${e.message ? `: ${e.message}` : ''}).` : 'Não foi possível falar com o WhatsApp.' } };
  }
  const waId = enviado?.messages?.[0]?.id || null;
  const texto = renderizar(templates.get(template_nome)?.corpo, variaveis) || `[template ${template_nome}] ${variaveis.join(' | ')}`;
  try {
    if (!conv || (crmLigado && (conv.canal_numero || 'clinica') !== canal)) {
      let q = supabase.from('ai_conversations').select('id').in('patient_phone', phoneVariants(telefone));
      if (crmLigado) q = q.eq('canal_numero', canal);
      const { data: convs } = await q.order('last_message_at', { ascending: false }).limit(1);
      conv = convs?.[0] || null;
    }
    if (conv) {
      await supabase.from('ai_messages').insert({
        conversation_id: conv.id, role: 'assistant', content: texto, sender_type: 'atendente',
        sender_id: atendente_id, sender_name: atendente_nome || 'Equipe', wa_message_id: waId, delivery_status: 'enviado',
      });
      await supabase.from('ai_conversations').update({ last_message_at: new Date().toISOString() }).eq('id', conv.id);
    }
    const contato = await buscarContato(telefone);
    if (contato) await registrarEvento(contato.id, 'atendente', `${atendente_nome || 'Equipe'} enviou o template ${template_nome}`, { wa_message_id: waId });
  } catch (err) {
    console.error('[crm] template enviado, mas não gravado na conversa:', err.message);
  }
  return { status: 200, body: { success: true, wa_message_id: waId, texto } };
}
