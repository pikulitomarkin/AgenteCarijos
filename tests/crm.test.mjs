// Testes do CRM (sem rede, sem banco, sem OpenAI): node --test tests/crm.test.mjs
// Supabase em memória (tests/fakeSupabase.mjs), axios e modelo de IA simulados.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import axios from 'axios';

process.env.OPENAI_API_KEY ||= 'teste';
process.env.SUPABASE_URL ||= 'http://localhost';
process.env.SUPABASE_SERVICE_KEY ||= 'teste';
process.env.WABA_PHONE_NUMBER_ID = '111';
process.env.WABA_TOKEN = 'token-teste';
process.env.AI_AGENT_ENABLED = 'true';
const CRM_ID = '222';
const ligarCrm = () => { process.env.WABA_PHONE_NUMBER_ID_CRM = CRM_ID; };
const desligarCrm = () => { delete process.env.WABA_PHONE_NUMBER_ID_CRM; };

const { criarBanco, comBanco } = await import('./fakeSupabase.mjs');
const { supabase } = await import('../services/supabase.js');
const ctx = await import('../services/numeroContext.js');
const wa = await import('../services/whatsappApi.js');
const crm = await import('../services/crm.js');
const custo = await import('../services/custoIa.js');
const { webhookHandler } = await import('../handlers/webhookHandler.js');
const { __test: agente } = await import('../services/aiAgent.js');
const disp = await import('../jobs/crmDispatcher.js');
const fup = await import('../jobs/crmFollowup.js');
const qual = await import('../jobs/crmQualidade.js');

const DEFAULTS = {
  crm_disparos: { status: 'pendente', tentativas: 0, prioridade: 5, variaveis: [], template_idioma: 'pt_BR' },
  crm_contatos: { etapa: 'na_fila', passar_humano: false, dados: {} },
  ai_conversations: { status: 'ativa', context: {}, atendimento_eventos: [] },
};
const banco = (inicial = {}, opts = {}) => criarBanco(inicial, { defaults: DEFAULTS, ...opts });

// Envios para a Graph API capturados (nada sai para a rede).
const enviados = [];
axios.post = async (url, payload) => {
  enviados.push({ url, payload });
  return { data: { messages: [{ id: `wamid.${enviados.length}` }] } };
};
axios.get = async () => { throw new Error('rede desligada nos testes'); };

// Modelo de IA simulado: devolve as respostas programadas, em ordem.
function modeloFalso(respostas) {
  const chamadas = [];
  return {
    chamadas,
    chat: { completions: { create: async (params) => {
      chamadas.push(params);
      const r = respostas.shift() || { content: 'Certo!' };
      return { model: 'gpt-5.5', choices: [{ message: { role: 'assistant', content: r.content ?? null, tool_calls: r.tool_calls } }], usage: { prompt_tokens: 1000, completion_tokens: 50, prompt_tokens_details: { cached_tokens: 400 } } };
    } } },
  };
}

function webhook(phoneNumberId, msg) {
  return {
    body: { object: 'whatsapp_business_account', entry: [{ changes: [{ field: 'messages', value: {
      metadata: { phone_number_id: phoneNumberId },
      contacts: [{ wa_id: msg.from, profile: { name: 'Fulana' } }],
      messages: [{ id: `in.${Math.random()}`, ...msg }],
    } }] }] },
  };
}
const res = { status() { return this; }, json() { return this; } };
const esperarMicro = () => new Promise(r => setTimeout(r, 20));

const DIA = 24 * 60 * 60 * 1000;
const AGORA = new Date('2026-12-01T13:00:00Z'); // terça, 10:00 em Brasília

function contato(id, telefone, extra = {}) {
  return { id, telefone, nome: 'Ana Souza', primeiro_nome: 'Ana', etapa: 'enviado', passar_humano: false, dados: {}, ...extra };
}

// ── Número do contexto e templates ─────────────────────────────────────────────────────

test('whatsappApi: envia pelo número do contexto (padrão clínica) ou pelo { numero } explícito', async () => {
  ligarCrm();
  enviados.length = 0;
  await wa.sendText('31999990000', 'oi');
  await ctx.comNumero('crm', () => wa.sendText('31999990000', 'oi crm'));
  await wa.sendTemplate('31999990000', 'crm_oferta_followup', ['Ana', 'Dr. X', 'na quinta (03/12) pela manhã'], { numero: 'crm' });
  assert.match(enviados[0].url, /\/111\/messages$/);
  assert.match(enviados[1].url, /\/222\/messages$/);
  assert.match(enviados[2].url, /\/222\/messages$/);
  const t = enviados[2].payload.template;
  assert.equal(t.name, 'crm_oferta_followup');
  assert.equal(t.language.code, 'pt_BR');
  assert.deepEqual(t.components, [{ type: 'body', parameters: [
    { type: 'text', text: 'Ana' }, { type: 'text', text: 'Dr. X' }, { type: 'text', text: 'na quinta (03/12) pela manhã' }] }]);
  desligarCrm();
  assert.throws(() => ctx.phoneNumberIdDe('crm'), /não configurado/);
  assert.equal(ctx.canalDoPhoneNumberId(CRM_ID), 'clinica', 'sem a variável, tudo é clínica');
});

test('textos: SAIR normalizado e botões de opt-out', () => {
  for (const t of ['SAIR', 'sair', ' Sair! ', 'SAÍR']) assert.ok(crm.ehSair(t), t);
  for (const t of ['sair da lista?', 'não quero sair', 'saindo']) assert.ok(!crm.ehSair(t), t);
  assert.equal(crm.classificarBotao({ type: 'button', button: { payload: 'Parar mensagens', text: 'Parar mensagens' } }), 'parar');
  assert.equal(crm.classificarBotao({ type: 'button', button: { payload: 'Não sou essa pessoa' } }), 'numero_errado');
  assert.equal(crm.classificarBotao({ type: 'button', button: { payload: 'Quero agendar' } }), null);
});

// ── Webhook: roteamento por número ─────────────────────────────────────────────────────

test('webhook: número do CRM → conversa canal crm, contexto da oferta no prompt e resposta pelo mesmo número', async () => {
  ligarCrm();
  const tel = '5531988887701';
  const db = banco({
    crm_contatos: [contato('ct1', tel)],
    crm_disparos: [{ id: 'd1', contato_id: 'ct1', trilha: 'R1', status: 'entregue', template_nome: 'crm_retorno_chegando',
      enviado_em: new Date(Date.now() - DIA).toISOString(), texto: 'Olá, Ana! ... com Thaís Bontempo na quarta (02/12) à tarde.',
      profissional_ofertado: 'Thaís Bontempo', especialidade: 'Psicologia', semana_inicio: '2026-11-30', semana_fim: '2026-12-05' }],
  });
  const modelo = modeloFalso([{ content: 'Que bom! Vou ver os horários da Thaís para você.' }, { content: 'Oi! Na clínica temos sim.' }]);
  agente.setClient(modelo);
  enviados.length = 0;
  await comBanco(supabase, db, async () => {
    await webhookHandler(webhook(CRM_ID, { from: tel, type: 'text', text: { body: 'Quero sim' } }), res);
    await webhookHandler(webhook('111', { from: tel, type: 'text', text: { body: 'Vocês atendem convênio?' } }), res);
    await esperarMicro();
  });
  agente.setClient(null);

  const convs = db.tabelas.ai_conversations;
  assert.equal(convs.length, 2, 'uma conversa por número');
  assert.deepEqual(convs.map(c => c.canal_numero).sort(), ['clinica', 'crm']);
  assert.equal(convs.find(c => c.canal_numero === 'crm').context.crm, true);
  assert.match(enviados[0].url, /\/222\/messages$/, 'resposta da conversa do CRM sai pelo número do CRM');
  assert.match(enviados[1].url, /\/111\/messages$/, 'resposta da conversa da clínica sai pela clínica');
  const prompt = modelo.chamadas[0].messages[0].content;
  assert.match(prompt, /CONTEXTO DO CRM/);
  assert.match(prompt, /Thaís Bontempo/);
  // A resposta marcou o disparo e o contato; disparo de 1 dia vale também no número da clínica (≤ 15 dias).
  assert.equal(db.tabelas.crm_disparos[0].status, 'respondido');
  assert.equal(db.tabelas.crm_contatos[0].etapa, 'respondeu');
  assert.match(modelo.chamadas[1].messages[0].content, /CONTEXTO DO CRM/);
  // Custo de IA registrado por chamada (entrada, cache e saída).
  const custos = db.tabelas.crm_custos_ia || [];
  assert.equal(custos.length, 2);
  assert.deepEqual(custos.map(c => c.canal_numero).sort(), ['clinica', 'crm']);
  assert.equal(custos[0].tokens_cache, 400);
});

test('webhook sem WABA_PHONE_NUMBER_ID_CRM: SAIR vai para o agente e nenhuma tabela do CRM é tocada', async () => {
  desligarCrm();
  const db = banco();
  agente.setClient(modeloFalso([{ content: 'Tudo bem!' }]));
  enviados.length = 0;
  await comBanco(supabase, db, async () => {
    await webhookHandler(webhook('111', { from: '5531988887702', type: 'text', text: { body: 'SAIR' } }), res);
    await esperarMicro();
  });
  agente.setClient(null);
  const crmTocadas = db.acessos.filter(a => a.tabela.startsWith('crm_') && !['crm_custos_ia', 'crm_config'].includes(a.tabela));
  assert.deepEqual(crmTocadas, []);
  assert.ok(!db.tabelas.ai_conversations[0].canal_numero, 'não grava canal_numero antes da configuração');
  assert.match(enviados[0].url, /\/111\/messages$/);
});

test('opt-out: SAIR → crm_opt_out, disparos cancelados, contato perdido e confirmação pelo mesmo número', async () => {
  ligarCrm();
  const tel = '5531988887703';
  const db = banco({
    crm_contatos: [contato('ct3', tel)],
    crm_disparos: [{ id: 'p1', contato_id: 'ct3', trilha: 'C1b', status: 'pendente', template_nome: 'crm_checkup_lembrete' },
      { id: 'p2', contato_id: 'ct3', trilha: 'C1', status: 'lido', template_nome: 'crm_checkup_2a5', enviado_em: new Date(Date.now() - DIA).toISOString() }],
  });
  enviados.length = 0;
  await comBanco(supabase, db, async () => {
    await webhookHandler(webhook(CRM_ID, { from: tel, type: 'text', text: { body: 'Sair' } }), res);
  });
  assert.equal(db.tabelas.crm_opt_out[0].origem, 'sair');
  assert.equal(db.tabelas.crm_opt_out[0].telefone, tel);
  assert.equal(db.tabelas.crm_disparos.find(d => d.id === 'p1').status, 'opt_out');
  const c = db.tabelas.crm_contatos[0];
  assert.equal(c.etapa, 'perdido');
  assert.equal(c.motivo_perda, 'opt_out');
  assert.ok(db.tabelas.crm_eventos.some(e => e.tipo === 'opt_out'));
  assert.equal(enviados.length, 1);
  assert.match(enviados[0].url, /\/222\/messages$/);
  assert.equal(enviados[0].payload.text.body, crm.RESPOSTA_OPT_OUT);
  assert.equal(db.tabelas.ai_messages.length, 2, 'troca gravada na conversa para a equipe ver');
});

test('opt-out: botões "Parar mensagens" (botao) e "Não sou essa pessoa" (numero_errado)', async () => {
  ligarCrm();
  const db = banco({ crm_contatos: [contato('ct4', '5531988887704'), contato('ct5', '5531988887705')] });
  enviados.length = 0;
  await comBanco(supabase, db, async () => {
    await webhookHandler(webhook(CRM_ID, { from: '5531988887704', type: 'button', button: { payload: 'Parar mensagens', text: 'Parar mensagens' } }), res);
    await webhookHandler(webhook('111', { from: '5531988887705', type: 'button', button: { payload: 'Não sou essa pessoa', text: 'Não sou essa pessoa' } }), res);
  });
  const oo = Object.fromEntries(db.tabelas.crm_opt_out.map(o => [o.telefone, o.origem]));
  assert.deepEqual(oo, { '5531988887704': 'botao', '5531988887705': 'numero_errado' });
  assert.equal(db.tabelas.crm_contatos.find(c => c.id === 'ct5').motivo_perda, 'numero_errado');
  assert.ok(db.acessos.some(a => a.tabela === 'whatsapp_notifications'), 'reaproveita registrar_numero_errado');
  assert.equal(enviados[1].payload.text.body, crm.RESPOSTA_NUMERO_ERRADO);
  assert.match(enviados[1].url, /\/111\/messages$/);
});

// ── Status da Meta ─────────────────────────────────────────────────────────────────────

test('status da Meta: entregue/lido avançam, não regridem; 131049 volta para a fila em 3 dias', async () => {
  ligarCrm();
  const db = banco({
    crm_contatos: [contato('ct6', '5531988887706', { etapa: 'na_fila' })],
    crm_disparos: [
      { id: 's1', contato_id: 'ct6', status: 'enviando', wa_message_id: 'w1', trilha: 'R1', template_nome: 't' },
      { id: 's2', contato_id: 'ct6', status: 'enviado', wa_message_id: 'w2', trilha: 'R1', template_nome: 't', custo_estimado: 0.344, enviado_em: new Date().toISOString() },
    ],
  });
  await comBanco(supabase, db, async () => {
    await crm.atualizarStatusDisparos([{ id: 'w1', status: 'sent', timestamp: '1764590000' }]);
    await crm.atualizarStatusDisparos([{ id: 'w1', status: 'read', timestamp: '1764590100' }]);
    await crm.atualizarStatusDisparos([{ id: 'w1', status: 'delivered', timestamp: '1764590050' }]);
    await crm.atualizarStatusDisparos([{ id: 'w2', status: 'failed', errors: [{ code: 131049, title: 'ecosystem' }] }]);
  });
  const [s1, s2] = db.tabelas.crm_disparos;
  assert.equal(s1.status, 'lido');
  assert.ok(s1.lido_em && s1.entregue_em);
  assert.equal(s2.status, 'pendente');
  assert.equal(s2.agendado_para, crm.somarDias(crm.agoraBRT().data, 3));
  assert.equal(s2.custo_estimado, null, '131049 não conta no gasto');
  assert.equal(db.tabelas.crm_contatos[0].etapa, 'enviado');
});

// ── Regras do disparador ───────────────────────────────────────────────────────────────

test('disparador: limite do dia, teto de gasto, horário e feriados', () => {
  assert.equal(disp.limiteDoDia({ rampa: { '2026-12-01': 3500 }, limite_conta: { por_dia: 10000 }, cota_clinica: { por_dia: 1500 } }, '2026-12-01'), 3500);
  assert.equal(disp.limiteDoDia({ rampa: { '2026-12-01': 3500 }, limite_conta: { por_dia: 2000 }, cota_clinica: { por_dia: 1500 } }, '2026-12-01'), 500);
  assert.equal(disp.limiteDoDia({ rampa: {}, limite_conta: { por_dia: null }, cota_clinica: { por_dia: 1500 } }, '2026-12-01'), Infinity);
  assert.equal(disp.limiteDoDia({ rampa: {}, limite_conta: { por_dia: 1000 }, cota_clinica: { por_dia: 1500 } }, '2026-12-01'), 0);
  const orc = { por_dia_brl: 500, reserva_ia_brl: 80 };
  assert.equal(disp.tetoMeta(orc, 10), 420);
  assert.equal(disp.tetoMeta(orc, 95), 405, 'gasto real da IA acima da reserva reduz o teto');
  assert.equal(Math.floor(disp.tetoMeta(orc, 0) / 0.344), 1220, '~1.220 mensagens/dia');
  const h = { dias_uteis: ['08:00', '18:00'], sabado: ['08:00', '12:00'], domingo: null };
  assert.ok(disp.dentroDoHorario(h, { data: '2026-12-01', minutos: 8 * 60, diaSemana: 2 }));
  assert.ok(!disp.dentroDoHorario(h, { data: '2026-12-01', minutos: 18 * 60, diaSemana: 2 }));
  assert.ok(!disp.dentroDoHorario(h, { data: '2026-12-05', minutos: 13 * 60, diaSemana: 6 }));
  assert.ok(!disp.dentroDoHorario(h, { data: '2026-12-06', minutos: 10 * 60, diaSemana: 0 }));
  for (const f of ['2026-12-08', '2026-12-24', '2026-12-25', '2026-12-31']) assert.ok(!disp.dentroDoHorario(h, { data: f, minutos: 600, diaSemana: 2 }), f);
});

function filaBase(n, extra = () => ({})) {
  const contatos = [], disparos = [];
  for (let i = 0; i < n; i++) {
    contatos.push(contato(`c${i}`, `55319888800${String(i).padStart(2, '0')}`, { etapa: 'na_fila' }));
    disparos.push({ id: `x${i}`, contato_id: `c${i}`, trilha: 'C1', template_nome: 'crm_checkup_2a5', variaveis: [`P${i}`, 'texto'], agendado_para: '2026-12-01', prioridade: 5, ...extra(i) });
  }
  return { contatos, disparos };
}

async function rodar(db, deps = {}) {
  disp.__resetDisparador();
  const ordem = [];
  const enviar = deps.enviar || (async (tel, tpl, vars, opts) => { ordem.push({ tel, tpl, vars, opts }); return { messages: [{ id: `wm.${ordem.length}` }] }; });
  const r = await comBanco(supabase, db, () => disp.rodadaDisparador({ agora: () => AGORA, esperar: async () => {}, enviar }));
  return { r, ordem };
}

test('disparador: ordem agendado_para → prioridade → horário, teto de gasto e número do CRM', async () => {
  ligarCrm();
  const { contatos, disparos } = filaBase(5);
  disparos[0].agendado_para = '2026-12-01'; disparos[0].prioridade = 1;
  disparos[1].agendado_para = '2026-11-30'; disparos[1].prioridade = 9; // sobra de ontem sai primeiro
  disparos[2].prioridade = 1; disparos[2].horario_sugerido = '08:00';
  disparos[0].horario_sugerido = '09:00';
  disparos[3].agendado_para = '2026-12-02'; // amanhã: não sai
  const db = banco({ crm_contatos: contatos, crm_disparos: disparos, crm_config: [
    { chave: 'orcamento', valor: { por_dia_brl: 1.2, reserva_ia_brl: 0.1, preco_marketing_brl: 0.344, preco_utility_brl: 0.037 } },
  ] });
  const { r, ordem } = await rodar(db);
  // teto = 1,2 − 0,1 = 1,1 → cabem 3 mensagens de R$ 0,344.
  assert.equal(r.enviados, 3);
  assert.deepEqual(ordem.map(o => o.vars[0]), ['P1', 'P2', 'P0']);
  assert.ok(ordem.every(o => o.opts.numero === 'crm'));
  const porId = Object.fromEntries(db.tabelas.crm_disparos.map(d => [d.id, d]));
  assert.equal(porId.x1.status, 'enviado');
  assert.equal(porId.x1.custo_estimado, 0.344);
  assert.equal(porId.x1.wa_message_id, 'wm.1');
  assert.equal(porId.x4.status, 'pendente', 'não coube no teto: fica para o próximo dia útil');
  assert.equal(porId.x3.status, 'pendente');
  assert.equal(db.tabelas.crm_contatos.find(c => c.id === 'c1').etapa, 'enviado');
  // Segunda rodada no mesmo dia: o gasto do dia já está no teto.
  const segunda = await rodar(db);
  assert.equal(segunda.r.motivo, 'teto de gasto');
  assert.equal(segunda.ordem.length, 0);
});

test('disparador: gasto de IA acima da reserva reduz o teto; limite da conta − cota da clínica', async () => {
  ligarCrm();
  const { contatos, disparos } = filaBase(4);
  const db = banco({ crm_contatos: contatos, crm_disparos: disparos,
    crm_custos_ia: [{ id: 'ia1', data: '2026-12-01', custo_brl: 0.5 }],
    crm_config: [{ chave: 'orcamento', valor: { por_dia_brl: 1.2, reserva_ia_brl: 0.1, preco_marketing_brl: 0.344 } }] });
  const { r } = await rodar(db);
  assert.equal(r.enviados, 2, 'teto = 1,2 − 0,5 = 0,7');

  const f2 = filaBase(4);
  const db2 = banco({ crm_contatos: f2.contatos, crm_disparos: f2.disparos,
    crm_config: [{ chave: 'limite_conta', valor: { por_dia: 1502 } }, { chave: 'cota_clinica', valor: { por_dia: 1500 } }] });
  assert.equal((await rodar(db2)).r.enviados, 2);
});

test('disparador: ondas liberadas, opt-out, pausas e reserva atômica (sem envio duplicado)', async () => {
  ligarCrm();
  const { contatos, disparos } = filaBase(6, (i) => ({ onda: i < 4 ? '1 Piloto (30/11-01/12)' : '2 Escala' }));
  disparos[5].onda = null; disparos[5].trilha = 'FUP'; // operacional: não depende de onda
  disparos[3].trilha = 'C2';
  const db = banco({ crm_contatos: contatos, crm_disparos: disparos,
    crm_opt_out: [{ telefone: contatos[1].telefone, origem: 'manual' }],
    crm_config: [{ chave: 'ondas_liberadas', valor: ['1 Piloto (30/11-01/12)'] }, { chave: 'pausas', valor: { global: false, trilhas: ['C2'], profissionais: [] } }] });
  let primeira = true;
  const ordem = [];
  // Durante o 1º envio, "outro processo" reserva o disparo x2: ele não pode sair de novo daqui.
  const enviar = async (tel, tpl, vars) => {
    if (primeira) { primeira = false; db.tabelas.crm_disparos.find(d => d.id === 'x2').status = 'enviando'; }
    ordem.push(vars[0]);
    return { messages: [{ id: `w${ordem.length}` }] };
  };
  await rodar(db, { enviar });
  const porId = Object.fromEntries(db.tabelas.crm_disparos.map(d => [d.id, d]));
  assert.deepEqual(ordem, ['P0', 'P5']);
  assert.equal(porId.x1.status, 'opt_out');
  assert.equal(porId.x2.status, 'enviando', 'reservado pelo outro processo: não enviado aqui');
  assert.equal(porId.x3.status, 'pendente', 'trilha pausada fica na fila');
  assert.equal(porId.x4.status, 'pendente', 'onda não liberada fica na fila');
});

test('disparador: C1b só sai 7 dias depois do C1 sem resposta', async () => {
  ligarCrm();
  const cts = [contato('a', '5531977770001'), contato('b', '5531977770002'), contato('c', '5531977770003')];
  const base = { trilha: 'C1b', template_nome: 'crm_checkup_lembrete', agendado_para: '2026-12-01' };
  const db = banco({ crm_contatos: cts, crm_disparos: [
    { id: 'pa', contato_id: 'a', trilha: 'C1', status: 'respondido', template_nome: 'crm_checkup_2a5', agendado_para: '2026-11-20', enviado_em: '2026-11-20T12:00:00Z', respondido_em: '2026-11-21T12:00:00Z' },
    { id: 'pb', contato_id: 'b', trilha: 'C1', status: 'lido', template_nome: 'crm_checkup_2a5', agendado_para: '2026-11-28', enviado_em: '2026-11-28T12:00:00Z' },
    { id: 'pc', contato_id: 'c', trilha: 'C1', status: 'entregue', template_nome: 'crm_checkup_2a5', agendado_para: '2026-11-23', enviado_em: '2026-11-23T12:00:00Z' },
    { id: 'fa', contato_id: 'a', depende_de: 'pa', ...base },
    { id: 'fb', contato_id: 'b', depende_de: 'pb', ...base },
    { id: 'fc', contato_id: 'c', depende_de: 'pc', ...base },
  ] });
  // O contato 'a' respondeu: a etapa não é 'enviado'. Mesmo assim o motivo é o C1 respondido.
  db.tabelas.crm_contatos[0].etapa = 'enviado';
  const { ordem } = await rodar(db);
  const porId = Object.fromEntries(db.tabelas.crm_disparos.map(d => [d.id, d]));
  assert.equal(porId.fa.status, 'cancelado');
  assert.equal(porId.fb.status, 'pendente', 'só 3 dias: espera');
  assert.equal(porId.fc.status, 'enviado', '8 dias sem resposta: envia');
  assert.equal(ordem.length, 1);
});

function agenda(doctorId, data, inicio, fim, intervalo = 30) {
  return { id: `${doctorId}-${data}-${inicio}`, doctor_id: doctorId, date: data, start_time: inicio, end_time: fim, interval_minutes: intervalo };
}

test('disparador: regra das vagas (agenda cheia → pausado; abriu vaga → volta para a fila)', async () => {
  ligarCrm();
  const oferta = { trilha: 'R1', template_nome: 'crm_retorno_chegando', agendado_para: '2026-12-01', doctor_id: 'docA', profissional_ofertado: 'Dra. Rachel Mattos', semana_inicio: '2026-12-07', semana_fim: '2026-12-12' };
  const db = banco({
    crm_contatos: [contato('v1', '5531966660001', { etapa: 'na_fila' }), contato('v2', '5531966660002', { etapa: 'na_fila' })],
    crm_disparos: [{ id: 'o1', contato_id: 'v1', ...oferta },
      { id: 'o2', contato_id: 'v2', ...oferta, semana_inicio: '2026-11-23', semana_fim: '2026-11-28' }],
    // 2 horários na semana (09:00 e 09:30), um ocupado → 1 livre < 3.
    schedule_slots: [agenda('docA', '2026-12-09', '09:00', '10:00')],
    appointments: [{ id: 'ap1', doctor_id: 'docA', date: '2026-12-09', time: '09:00:00', status: 'agendado', deleted_at: null }],
  });
  await rodar(db);
  const porId = () => Object.fromEntries(db.tabelas.crm_disparos.map(d => [d.id, d]));
  assert.equal(porId().o1.status, 'pausado');
  assert.equal(porId().o1.motivo_status, 'agenda cheia');
  assert.equal(porId().o2.status, 'cancelado', 'semana ofertada já passou');

  db.tabelas.schedule_slots.push(agenda('docA', '2026-12-10', '14:00', '15:00')); // +2 livres → 3
  const cfg = await comBanco(supabase, db, () => crm.carregarConfig());
  const voltaram = await comBanco(supabase, db, () => disp.reavaliarPausados(cfg, '2026-12-01'));
  assert.equal(voltaram, 1);
  assert.equal(porId().o1.status, 'pendente');
  const { ordem } = await rodar(db);
  assert.equal(ordem.length, 1);
  assert.equal(porId().o1.status, 'enviado');
});

test('disparador: erro 131049 volta para a fila em 3 dias; outro erro → falhou', async () => {
  ligarCrm();
  const { contatos, disparos } = filaBase(2);
  const db = banco({ crm_contatos: contatos, crm_disparos: disparos });
  const erro = (code) => Object.assign(new Error('meta'), { response: { data: { error: { code, message: 'x' } } } });
  let n = 0;
  await rodar(db, { enviar: async () => { throw erro(n++ === 0 ? 131049 : 132001); } });
  const [a, b] = db.tabelas.crm_disparos;
  assert.equal(a.status, 'pendente');
  assert.equal(a.agendado_para, '2026-12-04');
  assert.match(a.motivo_status, /131049/);
  assert.equal(b.status, 'falhou');
  assert.match(b.motivo_status, /132001/);
});

// ── Follow-up ──────────────────────────────────────────────────────────────────────────

test('follow-up: oferta sem resposta há 3 dias → FUP com dias livres; sem vaga → não envia', async () => {
  ligarCrm();
  const enviadoEm = new Date(AGORA.getTime() - 3.5 * DIA).toISOString();
  const oferta = { trilha: 'R2', status: 'lido', template_nome: 'crm_retorno_vencido', enviado_em: enviadoEm, onda: '1 Piloto (30/11-01/12)', variante: 'A' };
  const db = banco({
    crm_contatos: [contato('f1', '5531955550001'), contato('f2', '5531955550002')],
    crm_disparos: [
      { id: 'of1', contato_id: 'f1', ...oferta, doctor_id: 'docB', profissional_ofertado: 'Dra. Rachel Mattos', variaveis: ['Ana', 'ao gastroenterologista', 'a gastroenterologista Dra. Rachel Mattos', 'na terça (01/12) à tarde'] },
      { id: 'of2', contato_id: 'f2', ...oferta, doctor_id: 'docC', profissional_ofertado: 'Dr. Sem Vaga', variaveis: ['Ana', 'x', 'Dr. Sem Vaga', 'y'] },
    ],
    schedule_slots: [agenda('docB', '2026-12-03', '08:00', '09:00'), agenda('docB', '2026-12-04', '14:00', '15:00')],
  });
  const n = await comBanco(supabase, db, () => fup.criarFollowups({ agora: AGORA }));
  assert.equal(n, 1);
  const f = db.tabelas.crm_disparos.find(d => d.id_externo === 'FUP-of1');
  assert.equal(f.template_nome, 'crm_oferta_followup');
  assert.equal(f.status, 'pendente');
  assert.deepEqual(f.variaveis, ['Ana', 'a gastroenterologista Dra. Rachel Mattos', 'na quinta (03/12) pela manhã e na sexta (04/12) à tarde']);
  assert.equal(f.depende_de, 'of1');
  assert.equal(f.onda, '1 Piloto (30/11-01/12)');
  assert.equal(db.tabelas.crm_disparos.find(d => d.id_externo === 'FUP-of2').status, 'cancelado');
  assert.ok(db.tabelas.crm_contatos.every(c => c.etapa === 'sem_resposta'));
  // Idempotente: rodar de novo não cria outro FUP.
  assert.equal(await comBanco(supabase, db, () => fup.criarFollowups({ agora: AGORA })), 0);
});

test('follow-up: FUP sem resposta há 7 dias → perdido (sem_resposta); com algo na fila, espera', async () => {
  ligarCrm();
  const db = banco({
    crm_contatos: [contato('g1', '5531944440001', { etapa: 'sem_resposta' }), contato('g2', '5531944440002'), contato('g3', '5531944440003')],
    crm_disparos: [
      { id: 'h1', contato_id: 'g1', trilha: 'FUP', status: 'entregue', enviado_em: new Date(AGORA.getTime() - 8 * DIA).toISOString(), template_nome: 'crm_oferta_followup' },
      { id: 'h2', contato_id: 'g2', trilha: 'E1', status: 'lido', enviado_em: new Date(AGORA.getTime() - 4 * DIA).toISOString(), template_nome: 'crm_exame_anual' },
      { id: 'h3', contato_id: 'g3', trilha: 'C1', status: 'lido', enviado_em: new Date(AGORA.getTime() - 9 * DIA).toISOString(), template_nome: 'crm_checkup_2a5' },
      { id: 'h4', contato_id: 'g3', trilha: 'C1b', status: 'pendente', depende_de: 'h3', template_nome: 'crm_checkup_lembrete', agendado_para: '2026-12-01' },
    ],
  });
  const r = await comBanco(supabase, db, () => fup.atualizarSemResposta({ agora: AGORA }));
  const et = Object.fromEntries(db.tabelas.crm_contatos.map(c => [c.id, [c.etapa, c.motivo_perda || null]]));
  assert.deepEqual(et.g1, ['perdido', 'sem_resposta']);
  assert.deepEqual(et.g2, ['sem_resposta', null]);
  assert.deepEqual(et.g3, ['enviado', null], 'C1b ainda na fila');
  assert.deepEqual(r, { sem_resposta: 1, perdidos: 1 });
});

test('agenda: consulta criada depois do disparo → agendado; atendido → compareceu; falta → FALTA no dia seguinte', async () => {
  ligarCrm();
  fup.__resetFollowup();
  const db = banco({
    crm_contatos: [contato('k1', '5531933330001'), contato('k2', '5531933330002', { etapa: 'agendado', appointment_id: 'ak2', valor_esperado: 200 }),
      contato('k3', '5531933330003', { etapa: 'agendado', appointment_id: 'ak3' })],
    crm_disparos: [{ id: 'dk1', contato_id: 'k1', trilha: 'A2', status: 'lido', enviado_em: '2026-11-29T12:00:00Z', ticket: 180, template_nome: 't' },
      { id: 'dk1b', contato_id: 'k1', trilha: 'A2', status: 'pendente', template_nome: 't', agendado_para: '2026-12-05' },
      { id: 'dk3', contato_id: 'k3', trilha: 'R1', status: 'respondido', enviado_em: '2026-11-25T12:00:00Z', template_nome: 't', doctor_id: 'docF', profissional_ofertado: 'Dr. Gilson Araújo' }],
    appointments: [
      { id: 'ak1', patient_phone: '31933330001', doctor_id: 'docE', doctor_name: 'FULANO', date: '2026-12-09', time: '10:00:00', status: 'agendado', created_at: '2026-11-30T15:00:00Z', deleted_at: null, consultation_value: 250 },
      { id: 'ak2', patient_phone: '31933330002', doctor_id: 'docE', doctor_name: 'FULANO', date: '2026-11-30', time: '10:00:00', status: 'atendido', created_at: '2026-11-20T15:00:00Z', deleted_at: null, consultation_value: 220 },
      { id: 'ak3', patient_phone: '31933330003', doctor_id: 'docF', doctor_name: 'GILSON ARAUJO', date: '2026-11-30', time: '11:00:00', status: 'confirmado', created_at: '2026-11-26T15:00:00Z', deleted_at: null },
      { id: 'outro', patient_phone: '31900000000', doctor_id: 'docF', doctor_name: 'GILSON ARAUJO', date: '2026-11-30', time: '11:30:00', status: 'atendido', created_at: '2026-11-01T15:00:00Z', deleted_at: null },
    ],
  });
  const r = await comBanco(supabase, db, () => fup.sincronizarAgenda({ agora: AGORA }));
  const porId = Object.fromEntries(db.tabelas.crm_contatos.map(c => [c.id, c]));
  assert.equal(porId.k1.etapa, 'agendado');
  assert.equal(porId.k1.appointment_id, 'ak1');
  assert.equal(porId.k1.valor_esperado, 250);
  assert.equal(db.tabelas.crm_disparos.find(d => d.id === 'dk1b').status, 'cancelado', 'já agendou: sai da fila');
  assert.equal(porId.k2.etapa, 'compareceu');
  assert.equal(porId.k2.valor_real, 220);
  assert.equal(porId.k3.etapa, 'faltou');
  const falta = db.tabelas.crm_disparos.find(d => d.trilha === 'FALTA');
  assert.equal(falta.template_nome, 'crm_reagendar_falta');
  assert.deepEqual(falta.variaveis, ['Ana', 'Dr. Gilson Araújo', '30/11']);
  assert.equal(falta.agendado_para, '2026-12-01');
  assert.equal(r.faltaram, 1);
});

// ── Agente: VIP e agendamento ──────────────────────────────────────────────────────────

test('agente: contato VIP (passar_humano) é atendido pela IA, sem transferência automática', async () => {
  ligarCrm();
  const tel = '5531922220001';
  const db = banco({
    crm_contatos: [contato('vip', tel, { passar_humano: true })],
    crm_disparos: [{ id: 'dv', contato_id: 'vip', trilha: 'A1', status: 'entregue', template_nome: 'crm_reativacao_vip', enviado_em: new Date(Date.now() - DIA).toISOString(), profissional_ofertado: 'Dr. Gilson Araújo' }],
  });
  const modelo = modeloFalso([{ content: 'Claro! Na terça tenho 8:00 ou 9:30 com o Dr. Gilson. Qual prefere?' }]);
  agente.setClient(modelo);
  enviados.length = 0;
  await comBanco(supabase, db, () => webhookHandler(webhook(CRM_ID, { from: tel, type: 'text', text: { body: 'Pode ser na terça' } }), res));
  agente.setClient(null);
  assert.equal(modelo.chamadas.length, 1, 'a IA responde o VIP');
  const conv = db.tabelas.ai_conversations[0];
  assert.ok(!conv.atendimento_status, 'não vai para a fila da equipe');
  assert.notEqual(db.tabelas.crm_contatos[0].etapa, 'atendente');
  assert.match(enviados[0].payload.text.body, /Dr\. Gilson/);
  assert.match(enviados[0].url, /\/222\/messages$/);
});

test('agente: marcar_consulta com sucesso leva o contato para agendado', async () => {
  ligarCrm();
  const tel = '5531922220002';
  const db = banco({
    crm_contatos: [contato('ag', tel)],
    crm_disparos: [{ id: 'da', contato_id: 'ag', trilha: 'C1', status: 'lido', template_nome: 'crm_checkup_2a5', enviado_em: new Date(Date.now() - DIA).toISOString(), ticket: 150 }],
    doctors: [{ id: 'docR', full_name: 'RACHEL MATTOS', specialty: 'CLINICO GERAL', specialties: null, active: true, deleted_at: null }],
  });
  const args = { paciente_nome: 'Ana Souza', medico_nome: 'Rachel Mattos', data: '2026-12-10', horario: '09:00', convenio: 'Particular' };
  const modelo = modeloFalso([
    { content: null, tool_calls: [{ id: 'tc1', type: 'function', function: { name: 'marcar_consulta', arguments: JSON.stringify(args) } }] },
    { content: 'Prontinho, marcado!' },
  ]);
  agente.setClient(modelo);
  await comBanco(supabase, db, () => webhookHandler(webhook(CRM_ID, { from: tel, type: 'text', text: { body: 'Sim, pode marcar' } }), res));
  agente.setClient(null);
  assert.match(modelo.chamadas[0].messages[0].content, /CHECK-UP/);
  const c = db.tabelas.crm_contatos[0];
  assert.equal(c.etapa, 'agendado');
  assert.equal(c.appointment_id, db.tabelas.appointments[0].id);
  assert.equal(c.consulta_data, '2026-12-10');
  assert.equal(c.valor_esperado, 150);
});

// ── Custo de IA e qualidade ────────────────────────────────────────────────────────────

test('custo de IA: tokens com cache e preço padrão do gpt-5.5', () => {
  const preco = custo.precoDoModelo('gpt-5.4-mini', custo.PRECOS_PADRAO);
  assert.deepEqual(preco, { in: 5, cache: 0.5, out: 30 });
  const c = custo.calcularCusto({ prompt_tokens: 1_000_000, completion_tokens: 100_000, prompt_tokens_details: { cached_tokens: 500_000 } }, preco, 5.5);
  // 0,5M × 5 + 0,5M × 0,5 + 0,1M × 30 = 2,5 + 0,25 + 3 = US$ 5,75 → R$ 31,625
  assert.equal(c.custo_usd, 5.75);
  assert.equal(c.custo_brl, 31.625);
  assert.equal(custo.precoDoModelo('gpt-5.5-2026-01-01', { 'gpt-5.5': { in: 1, cache: 0.1, out: 2 } }).in, 1);
});

test('custo de IA: tabela ausente não quebra', async () => {
  custo.__resetCustoIa();
  const db = banco({}, { tabelasAusentes: ['crm_custos_ia', 'crm_config'] });
  await comBanco(supabase, db, () => custo.registrarCustoIa({ usage: { prompt_tokens: 10, completion_tokens: 1 }, modelo: 'gpt-5.5' }));
  custo.__resetCustoIa();
});

test('qualidade: tier vira limite da conta; amarela pausa as trilhas padrão (C2, C1)', async () => {
  ligarCrm();
  assert.equal(qual.limiteDoTier('TIER_10K'), 10000);
  assert.equal(qual.limiteDoTier('TIER_250'), 250);
  assert.equal(qual.limiteDoTier('TIER_UNLIMITED'), Infinity);
  const db = banco({
    crm_disparos: [{ id: 'q1', trilha: 'C2', status: 'pendente', template_nome: 'crm_checkup_5mais' }, { id: 'q2', trilha: 'R1', status: 'pendente', template_nome: 't' }],
  });
  const ler = async (numero) => (numero === 'crm'
    ? { quality_rating: 'YELLOW', whatsapp_business_manager_messaging_limit: 'TIER_10K' }
    : { quality_rating: 'GREEN', whatsapp_business_manager_messaging_limit: 'TIER_10K' });
  await comBanco(supabase, db, () => qual.rodadaQualidade({ ler }));
  assert.equal(db.tabelas.crm_qualidade.length, 2);
  assert.equal(db.tabelas.crm_qualidade[1].dados.numero, 'crm', 'o painel mostra a linha mais recente: a do CRM');
  const cfg = Object.fromEntries(db.tabelas.crm_config.map(r => [r.chave, r.valor]));
  assert.equal(cfg.limite_conta.por_dia, 10000);
  assert.deepEqual(cfg.pausas.trilhas, ['C2', 'C1']);
  assert.equal(db.tabelas.crm_disparos[0].status, 'pausado');
  assert.equal(db.tabelas.crm_disparos[0].motivo_status, 'qualidade amarela');
  assert.equal(db.tabelas.crm_disparos[1].status, 'pendente');
  desligarCrm();
});

test('template da equipe: usa a conversa indicada, envia pelo número dela e grava como atendente', async () => {
  ligarCrm();
  const db = banco({ ai_conversations: [{ id: 'cv1', patient_phone: '5531911110001', canal_numero: 'crm', status: 'ativa' }] });
  const chamadas = [];
  const enviar = async (tel, tpl, vars, opts) => { chamadas.push({ tel, tpl, vars, opts }); return { messages: [{ id: 'wt1' }] }; };
  const r = await comBanco(supabase, db, () => crm.enviarTemplateEquipe({
    template_nome: 'crm_retomar_atendimento', variaveis: ['Maria', 'a Juliana', 'o agendamento'],
    conversation_id: 'cv1', atendente_id: 'u1', atendente_nome: 'Juliana',
  }, { enviar, crmLigado: true }));
  assert.equal(r.status, 200);
  assert.equal(chamadas[0].tel, '5531911110001');
  assert.equal(chamadas[0].opts.numero, 'crm');
  const m = db.tabelas.ai_messages[0];
  assert.deepEqual([m.conversation_id, m.sender_type, m.sender_name, m.wa_message_id], ['cv1', 'atendente', 'Juliana', 'wt1']);
  const semCrm = await comBanco(supabase, db, () => crm.enviarTemplateEquipe({ telefone: '5531911110001', template_nome: 'x', numero: 'crm' }, { enviar, crmLigado: false }));
  assert.equal(semCrm.status, 400);
  desligarCrm();
});
