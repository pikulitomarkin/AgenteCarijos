// Testes da lista de tarefas 1 / Parte W (W1–W8): node --test tests/crm-w.test.mjs
// Sem rede, sem banco e sem OpenAI: Supabase em memória (tests/fakeSupabase.mjs), axios simulado.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import axios from 'axios';

process.env.OPENAI_API_KEY ||= 'teste';
process.env.SUPABASE_URL ||= 'http://localhost';
process.env.SUPABASE_SERVICE_KEY ||= 'teste';
process.env.WABA_PHONE_NUMBER_ID = '111';
process.env.WABA_TOKEN = 'token-teste';
process.env.AI_AGENT_ENABLED = 'true';
delete process.env.WABA_DRY_RUN;
const CRM_ID = '222';
process.env.WABA_PHONE_NUMBER_ID_CRM = CRM_ID;

const { criarBanco, comBanco } = await import('./fakeSupabase.mjs');
const { supabase } = await import('../services/supabase.js');
const wa = await import('../services/whatsappApi.js');
const crm = await import('../services/crm.js');
const custo = await import('../services/custoIa.js');
const { CallCost } = await import('../voice/custo.js');
const { callAction } = await import('../voice/graph.js');
const { textHandler } = await import('../handlers/textHandler.js');
const { webhookHandler } = await import('../handlers/webhookHandler.js');
const { __test: agente } = await import('../services/aiAgent.js');
const disp = await import('../jobs/crmDispatcher.js');
const fup = await import('../jobs/crmFollowup.js');
const qual = await import('../jobs/crmQualidade.js');
const custoReal = await import('../jobs/crmCustoReal.js');
const { criarResolverMedico } = await import('../scripts/crm-importar.mjs');
const { executeTool } = await import('../services/aiTools.js');

const DEFAULTS = {
  crm_disparos: { status: 'pendente', tentativas: 0, prioridade: 5, variaveis: [], template_idioma: 'pt_BR' },
  crm_contatos: { etapa: 'na_fila', passar_humano: false, dados: {} },
  ai_conversations: { status: 'ativa', context: {}, atendimento_eventos: [] },
};
const banco = (inicial = {}, opts = {}) => criarBanco(inicial, { defaults: DEFAULTS, ...opts });

// Tudo que iria para a rede é capturado aqui (nada sai).
const posts = [];
axios.post = async (url, payload) => {
  posts.push({ url, payload });
  return { data: { messages: [{ id: `wamid.${posts.length}` }] } };
};
let respostaGet = null;
const gets = [];
axios.get = async (url, opts) => {
  gets.push({ url, opts });
  if (respostaGet) return { data: respostaGet };
  throw new Error('rede desligada nos testes');
};

function modeloFalso(respostas) {
  const chamadas = [];
  return {
    chamadas,
    chat: { completions: { create: async (params) => {
      chamadas.push(params);
      const r = respostas.shift() || { content: 'Certo!' };
      return { model: 'gpt-5.5', choices: [{ message: { role: 'assistant', content: r.content ?? null, tool_calls: r.tool_calls } }], usage: { prompt_tokens: 100, completion_tokens: 10 } };
    } } },
  };
}

function webhook(phoneNumberId, value) {
  return { body: { object: 'whatsapp_business_account', entry: [{ changes: [{ field: 'messages', value: { metadata: { phone_number_id: phoneNumberId }, ...value } }] }] } };
}
const res = { status() { return this; }, json() { return this; } };
const esperarMicro = () => new Promise(r => setTimeout(r, 20));

const DIA = 24 * 60 * 60 * 1000;
const AGORA = new Date('2026-12-01T13:00:00Z'); // terça, 10:00 em Brasília

function contato(id, telefone, extra = {}) {
  return { id, telefone, nome: 'Ana Souza', primeiro_nome: 'Ana', etapa: 'enviado', passar_humano: false, dados: {}, ...extra };
}

// ── W1: pausa por qualidade ────────────────────────────────────────────────────────────

test('W1: decisão pura — GREEN nada, YELLOW trilhas configuráveis, RED pausa global com motivo', () => {
  const base = { pausas: { global: false, trilhas: ['A3'], profissionais: [] } };
  assert.deepEqual(qual.decidirPausaQualidade('GREEN', base), { acao: 'nenhuma', pausas: null, trilhas: [] });
  assert.equal(qual.decidirPausaQualidade(null, base).acao, 'nenhuma');

  const y = qual.decidirPausaQualidade('YELLOW', base);
  assert.deepEqual(y.trilhas, ['C2', 'C1'], 'padrão sem a chave');
  assert.deepEqual(y.pausas.trilhas, ['A3', 'C2', 'C1']);
  const yc = qual.decidirPausaQualidade('YELLOW', { ...base, qualidade_pausa_trilhas: ['E1', 'A3'] });
  assert.deepEqual(yc.trilhas, ['E1', 'A3']);
  assert.deepEqual(yc.pausas.trilhas, ['A3', 'E1']);
  assert.equal(qual.decidirPausaQualidade('YELLOW', { pausas: { trilhas: ['C2', 'C1'] } }).pausas, null, 'já pausadas: não regrava');
  assert.deepEqual(crm.trilhasPausaQualidade({ qualidade_pausa_trilhas: 'lixo' }), ['C2', 'C1']);

  const r = qual.decidirPausaQualidade('RED', base, AGORA);
  assert.equal(r.acao, 'global');
  assert.equal(r.pausas.global, true);
  assert.match(r.pausas.motivo_global, /vermelha \(RED\)/);
  assert.deepEqual(r.pausas.trilhas, ['A3'], 'mantém o resto da pausa');
  // Pausa global manual (como em produção) sem motivo: só acrescenta o motivo; com motivo: não mexe.
  const manual = qual.decidirPausaQualidade('RED', { pausas: { global: true, trilhas: [] } }, AGORA);
  assert.equal(manual.pausas.global, true);
  assert.match(manual.pausas.motivo_global, /RED/);
  assert.equal(qual.decidirPausaQualidade('RED', { pausas: { global: true, motivo_global: 'manual' } }).pausas, null);
});

function filaQualidade() {
  return [
    { id: 'q1', trilha: 'C2', status: 'pendente', template_nome: 'crm_checkup_5mais' },
    { id: 'q2', trilha: 'C1', status: 'pendente', template_nome: 'crm_checkup_2a5' },
    { id: 'q3', trilha: 'E1', status: 'pendente', template_nome: 'crm_exame_anual' },
    { id: 'q4', trilha: 'R1', status: 'pendente', template_nome: 'crm_retorno_chegando' },
  ];
}
const lerQualidade = (q) => async (numero) => ({ quality_rating: numero === 'crm' ? q : 'GREEN', whatsapp_business_manager_messaging_limit: 'TIER_10K' });
const configDe = (db) => Object.fromEntries((db.tabelas.crm_config || []).map(r => [r.chave, r.valor]));
const statusDe = (db) => Object.fromEntries(db.tabelas.crm_disparos.map(d => [d.id, d.status]));

test('W1: rodada GREEN não pausa nada', async () => {
  const db = banco({ crm_disparos: filaQualidade(), crm_config: [{ chave: 'pausas', valor: { global: false, trilhas: [], profissionais: [] } }] });
  const r = await comBanco(supabase, db, () => qual.rodadaQualidade({ ler: lerQualidade('GREEN') }));
  assert.equal(r.acao, 'nenhuma');
  assert.deepEqual(configDe(db).pausas, { global: false, trilhas: [], profissionais: [] });
  assert.ok(Object.values(statusDe(db)).every(s => s === 'pendente'));
});

test('W1: rodada YELLOW pausa as trilhas de crm_config.qualidade_pausa_trilhas', async () => {
  const db = banco({ crm_disparos: filaQualidade(), crm_config: [{ chave: 'qualidade_pausa_trilhas', valor: ['C2', 'E1'] }] });
  await comBanco(supabase, db, () => qual.rodadaQualidade({ ler: lerQualidade('YELLOW') }));
  assert.deepEqual(configDe(db).pausas.trilhas, ['C2', 'E1']);
  assert.equal(configDe(db).pausas.global, false);
  assert.deepEqual(statusDe(db), { q1: 'pausado', q2: 'pendente', q3: 'pausado', q4: 'pendente' });
  assert.equal(db.tabelas.crm_disparos[0].motivo_status, crm.MOTIVO_QUALIDADE_AMARELA);
});

test('W1: rodada RED pausa tudo (pausas.global) e registra o motivo', async () => {
  const db = banco({ crm_disparos: filaQualidade() });
  const r = await comBanco(supabase, db, () => qual.rodadaQualidade({ ler: lerQualidade('RED') }));
  assert.equal(r.acao, 'global');
  const p = configDe(db).pausas;
  assert.equal(p.global, true);
  assert.match(p.motivo_global, /RED/);
  assert.equal(p.pausado_por, 'qualidade');
  // O disparador não envia nada com a pausa global.
  const r2 = await comBanco(supabase, db, () => { disp.__resetDisparador(); return disp.rodadaDisparador({ agora: () => AGORA, esperar: async () => {}, enviar: async () => assert.fail('não pode enviar') }); });
  assert.equal(r2.motivo, 'pausa global');
});

test('W1: trilha tirada da pausa pela gestão → pausados por qualidade voltam para a fila', async () => {
  const db = banco({ crm_disparos: [
    { id: 'l1', trilha: 'C1', status: 'pausado', motivo_status: 'qualidade amarela', template_nome: 't' },
    { id: 'l2', trilha: 'C2', status: 'pausado', motivo_status: 'qualidade amarela', template_nome: 't' },
    { id: 'l3', trilha: 'C1', status: 'pausado', motivo_status: 'pausa manual', template_nome: 't' },
    { id: 'l4', trilha: 'R1', status: 'pausado', motivo_status: 'qualidade', template_nome: 't' },
  ] });
  const n = await comBanco(supabase, db, () => disp.liberarPausadosQualidade({ pausas: { global: false, trilhas: ['C2'] } }));
  assert.equal(n, 2);
  assert.deepEqual(statusDe(db), { l1: 'pendente', l2: 'pausado', l3: 'pausado', l4: 'pendente' });
});

// ── W2: custo das ligações de voz ──────────────────────────────────────────────────────

test('W2: fim da ligação grava o custo em crm_custos_ia e entra no gasto de IA do dia', async () => {
  custo.__resetCustoIa();
  const c = new CallCost('gpt-realtime-2.1');
  // usage simulado de duas respostas do realtime + transcrição.
  c.addResponse({ input_token_details: { text_tokens: 2000, audio_tokens: 10000, cached_tokens_details: { text_tokens: 1000, audio_tokens: 4000 } }, output_token_details: { text_tokens: 300, audio_tokens: 5000 } });
  c.addResponse({ input_token_details: { text_tokens: 1000, audio_tokens: 5000 }, output_token_details: { text_tokens: 100, audio_tokens: 2000 } });
  c.addTranscription({ type: 'tokens', input_token_details: { audio_tokens: 800, text_tokens: 0 }, output_tokens: 120 });
  const resumo = c.resumo(90);
  assert.ok(resumo.usd > 0);

  const hoje = crm.agoraBRT().data;
  const db = banco({ crm_custos_ia: [{ id: 'chat1', data: hoje, canal_numero: 'crm', modelo: 'gpt-5.5', custo_brl: 0.5 }] });
  await comBanco(supabase, db, () => custo.registrarCustoVoz({ resumo, telefone: '5531999990000', conversationId: 'conv-voz' }));
  const voz = db.tabelas.crm_custos_ia.find(r => r.conversation_id === 'conv-voz');
  assert.equal(voz.canal_numero, 'clinica');
  assert.equal(voz.modelo, 'gpt-realtime-2.1');
  assert.equal(voz.data, hoje);
  assert.equal(voz.tokens_cache, 5000);
  // entrada = texto+áudio (com cache) das respostas + áudio da transcrição
  assert.equal(voz.tokens_entrada, 2000 + 10000 + 1000 + 5000 + 800);
  assert.equal(voz.tokens_saida, 300 + 5000 + 100 + 2000 + 120);
  assert.equal(voz.custo_usd, resumo.usd);
  assert.equal(voz.custo_brl, Math.round(resumo.usd * 5.5 * 1e6) / 1e6);

  const gasto = await comBanco(supabase, db, () => disp.gastoIaHoje(hoje));
  assert.equal(Math.round(gasto * 1e6), Math.round((0.5 + voz.custo_brl) * 1e6), 'gasto_ia do dia inclui a voz');
  custo.__resetCustoIa();
});

test('W2: sem a tabela crm_custos_ia o fim da ligação não quebra', async () => {
  custo.__resetCustoIa();
  const db = banco({}, { tabelasAusentes: ['crm_custos_ia', 'crm_config'] });
  await comBanco(supabase, db, () => custo.registrarCustoVoz({ resumo: new CallCost('gpt-realtime-2.1').resumo(10) }));
  custo.__resetCustoIa();
});

// ── W3: sem classificador externo ──────────────────────────────────────────────────────

test('W3: texto em resposta ao lembrete vai para o agente, sem chamar serviço externo', async () => {
  const db = banco({ whatsapp_notifications: [{ id: 'n1', patient_phone: '5531988880001', status: 'enviado' }] });
  posts.length = 0;
  const r = await comBanco(supabase, db, () => textHandler({ id: 'n1' }, 'sim, confirmo'));
  assert.equal(r, false, 'não resolvido aqui: quem chamou encaminha ao agente');
  assert.equal(posts.length, 0, 'nenhuma chamada HTTP (o DeepSeek dava 401)');
  const n = db.tabelas.whatsapp_notifications[0];
  assert.equal(n.patient_response, 'sim, confirmo');
  assert.equal(n.response_type, 'text');
  assert.equal(n.ai_intent, 'AGENTE_IA');
  assert.equal(n.status, 'enviado', 'quem confirma é o agente (confirmar_consulta)');
});

test('W3: webhook — texto ao lembrete chega ao agente com o lembrete no prompt; botão Confirmar segue igual', async () => {
  delete process.env.WABA_PHONE_NUMBER_ID_CRM; // fluxo da clínica, como antes do CRM
  const tel = '5531988880002';
  const appt = { id: 'ap1', patient_name: 'Ana Souza', patient_phone: tel, doctor_id: 'docA', doctor_name: 'Dra. X', date: '2026-12-10', time: '09:00:00', status: 'agendado' };
  const notif = (id) => ({ id, patient_phone: tel, patient_name: 'Ana Souza', status: 'enviado', sent_at: new Date().toISOString(), appointment_id: 'ap1', doctor_name: 'Dra. X', appointment_date: '2026-12-10', appointment_time: '09:00:00', appointments: appt });
  const db = banco({ whatsapp_notifications: [notif('n2')], appointments: [{ ...appt }] });
  const modelo = modeloFalso([{ content: 'Prontinho, confirmei!' }]);
  agente.setClient(modelo);
  posts.length = 0;
  await comBanco(supabase, db, async () => {
    await webhookHandler(webhook('111', { contacts: [{ wa_id: tel, profile: { name: 'Ana' } }], messages: [{ id: 'm1', from: tel, type: 'text', text: { body: 'sim' } }] }), res);
    await esperarMicro();
  });
  agente.setClient(null);
  assert.equal(modelo.chamadas.length, 1, 'o agente respondeu');
  assert.match(modelo.chamadas[0].messages[0].content, /Lembretes recentes/);
  assert.ok(posts.every(p => !/deepseek/.test(p.url)), 'nenhuma chamada ao DeepSeek');
  assert.equal(posts.at(-1).payload.text.body, 'Prontinho, confirmei!');

  // Botão do lembrete: confirma direto, como sempre.
  db.tabelas.whatsapp_notifications.push(notif('n3'));
  db.tabelas.whatsapp_notifications[0].status = 'confirmado';
  posts.length = 0;
  await comBanco(supabase, db, async () => {
    await webhookHandler(webhook('111', { contacts: [{ wa_id: tel }], messages: [{ id: 'm2', from: tel, type: 'interactive', interactive: { type: 'button_reply', button_reply: { id: 'CONFIRMAR', title: '✅ Confirmar' } } }] }), res);
  });
  assert.equal(db.tabelas.appointments[0].status, 'confirmado');
  assert.equal(db.tabelas.whatsapp_notifications.find(n => n.id === 'n3').button_clicked, 'CONFIRMAR');
  assert.match(posts[0].payload.text.body, /confirmada com sucesso/);
  process.env.WABA_PHONE_NUMBER_ID_CRM = CRM_ID;
});

// ── W4: status 'faltou' ────────────────────────────────────────────────────────────────

test("W4: consulta com status 'faltou' → contato Faltou + disparo FALTA (sem precisar da heurística)", async () => {
  fup.__resetFollowup();
  const db = banco({
    crm_contatos: [contato('w4a', '5531933340001', { etapa: 'agendado', appointment_id: 'f1' })],
    crm_disparos: [{ id: 'dw4', contato_id: 'w4a', trilha: 'R1', status: 'respondido', enviado_em: '2026-11-25T12:00:00Z', template_nome: 't', doctor_id: 'docF', profissional_ofertado: 'Dr. Gilson Araújo' }],
    // Nenhuma outra consulta do dia 'atendido': a heurística não marcaria falta.
    appointments: [{ id: 'f1', patient_phone: '31933340001', doctor_id: 'docF', doctor_name: 'GILSON ARAUJO', date: '2026-11-30', time: '11:00:00', status: 'faltou', created_at: '2026-11-26T15:00:00Z', deleted_at: null }],
  });
  const r = await comBanco(supabase, db, () => fup.sincronizarAgenda({ agora: AGORA }));
  assert.equal(r.faltaram, 1);
  assert.equal(db.tabelas.crm_contatos[0].etapa, 'faltou');
  const falta = db.tabelas.crm_disparos.find(d => d.trilha === 'FALTA');
  assert.equal(falta.template_nome, 'crm_reagendar_falta');
  assert.equal(falta.id_externo, 'FALTA-f1');
  assert.deepEqual(falta.variaveis, ['Ana', 'Dr. Gilson Araújo', '30/11']);
  assert.equal(falta.agendado_para, '2026-12-01');
  assert.ok(db.tabelas.crm_eventos.some(e => /marcado na agenda/.test(e.descricao)));
  // Idempotente.
  await comBanco(supabase, db, () => fup.sincronizarAgenda({ agora: AGORA }));
  assert.equal(db.tabelas.crm_disparos.filter(d => d.trilha === 'FALTA').length, 1);
});

test("W4: com o status 'faltou' em uso, a heurística não marca falta; sem ele, continua como fallback", async () => {
  const montar = (comFaltou) => banco({
    crm_contatos: [contato('w4b', '5531933340002', { etapa: 'agendado', appointment_id: 'h1' })],
    appointments: [
      { id: 'h1', patient_phone: '31933340002', doctor_id: 'docG', doctor_name: 'X', date: '2026-11-30', time: '10:00:00', status: 'confirmado', created_at: '2026-11-20T15:00:00Z', deleted_at: null },
      { id: 'h2', patient_phone: '31900000001', doctor_id: 'docG', doctor_name: 'X', date: '2026-11-30', time: '10:30:00', status: 'atendido', created_at: '2026-11-20T15:00:00Z', deleted_at: null },
      ...(comFaltou ? [{ id: 'h3', patient_phone: '31900000002', doctor_id: 'docH', doctor_name: 'Y', date: '2026-11-27', time: '08:00:00', status: 'faltou', created_at: '2026-11-20T15:00:00Z', deleted_at: null }] : []),
    ],
  });
  fup.__resetFollowup();
  const emUso = montar(true);
  assert.equal(await comBanco(supabase, emUso, () => fup.statusFaltouEmUso('2026-12-01')), true);
  await comBanco(supabase, emUso, () => fup.sincronizarAgenda({ agora: AGORA }));
  assert.equal(emUso.tabelas.crm_contatos[0].etapa, 'agendado', 'recepção marca faltas na agenda: sem "faltou", não é falta');

  fup.__resetFollowup();
  const semStatus = montar(false);
  assert.equal(await comBanco(supabase, semStatus, () => fup.statusFaltouEmUso('2026-12-01')), false);
  await comBanco(supabase, semStatus, () => fup.sincronizarAgenda({ agora: AGORA }));
  assert.equal(semStatus.tabelas.crm_contatos[0].etapa, 'faltou', 'fallback: heurística de antes');
});

test("W4: falta corrigida na agenda ('atendido') → Compareceu e o FALTA pendente é cancelado", async () => {
  fup.__resetFollowup();
  const db = banco({
    crm_contatos: [contato('w4c', '5531933340003', { etapa: 'faltou', appointment_id: 'c1', valor_esperado: 200 })],
    crm_disparos: [{ id: 'fc', id_externo: 'FALTA-c1', contato_id: 'w4c', trilha: 'FALTA', status: 'pendente', template_nome: 'crm_reagendar_falta', agendado_para: '2026-12-01' }],
    appointments: [{ id: 'c1', patient_phone: '31933340003', doctor_id: 'docF', doctor_name: 'X', date: '2026-11-30', time: '11:00:00', status: 'atendido', created_at: '2026-11-26T15:00:00Z', deleted_at: null, consultation_value: 250 }],
  });
  const r = await comBanco(supabase, db, () => fup.sincronizarAgenda({ agora: AGORA }));
  assert.equal(r.compareceram, 1);
  assert.equal(db.tabelas.crm_contatos[0].etapa, 'compareceu');
  assert.equal(db.tabelas.crm_contatos[0].valor_real, 250);
  assert.equal(db.tabelas.crm_disparos[0].status, 'cancelado');
});

// ── W5: custo real da Meta ─────────────────────────────────────────────────────────────

const t0 = Math.floor(new Date('2026-11-30T03:00:00Z').getTime() / 1000); // 30/11 00:00 em Brasília
function respostaPricing(custoMarketing, volume = 100) {
  return {
    id: '1449892593700901', currency: 'USD',
    pricing_analytics: { data: [{ data_points: [
      { start: t0, end: t0 + 86400, pricing_category: 'MARKETING', pricing_type: 'REGULAR', volume, cost: custoMarketing },
      { start: t0, end: t0 + 86400, pricing_category: 'UTILITY', pricing_type: 'REGULAR', volume: 40, cost: 0.27 },
      { start: t0, end: t0 + 86400, pricing_category: 'SERVICE', pricing_type: 'FREE_CUSTOMER_SERVICE', volume: 300, cost: 0 },
      { start: t0, end: t0 + 86400, pricing_category: 'MARKETING', pricing_type: 'FREE_ENTRY_POINT', volume: 5, cost: 0 },
    ] }] },
  };
}

test('W5: resumo do pricing_analytics — preço médio real × configurado e aviso acima de 10%', () => {
  const cfg = { orcamento: { preco_marketing_brl: 0.344 } };
  const ok = custoReal.resumirPricing(respostaPricing(6.25), cfg, { agora: AGORA });
  assert.equal(ok.moeda, 'USD');
  assert.equal(ok.mensagens_marketing_cobradas, 100, 'FREE_ENTRY_POINT não entra no preço médio');
  assert.equal(ok.preco_marketing_real_brl, 0.3438); // 6,25/100 × 5,5
  assert.equal(ok.aviso, null);
  assert.equal(ok.por_categoria.UTILITY.preco_medio_brl, 0.0371);
  assert.equal(ok.por_dia[0].data, '2026-11-30');
  assert.equal(ok.por_dia[0].marketing_volume, 100);

  const caro = custoReal.resumirPricing(respostaPricing(8), cfg, { agora: AGORA });
  assert.equal(caro.preco_marketing_real_brl, 0.44);
  assert.equal(caro.diferenca_pct, 27.9);
  assert.match(caro.aviso, /difere \+27,9%/);
  assert.match(caro.aviso, /nada foi alterado/);

  const barato = custoReal.resumirPricing(respostaPricing(5), cfg, { agora: AGORA });
  assert.match(barato.aviso, /difere -20,1%/);
  const brl = custoReal.resumirPricing({ ...respostaPricing(34.4), currency: 'BRL' }, cfg, { agora: AGORA });
  assert.equal(brl.preco_marketing_real_brl, 0.344);
  assert.equal(custoReal.resumirPricing({}, cfg).preco_marketing_real_brl, null, 'sem dados: sem comparação');
});

test('W5: rodada lê a WABA (WABA_ID), grava crm_config.custo_real e não altera o orçamento', async () => {
  const orcamento = { por_dia_brl: 500, reserva_ia_brl: 80, preco_marketing_brl: 0.344, preco_utility_brl: 0.037 };
  const db = banco({ crm_config: [{ chave: 'orcamento', valor: orcamento }] });
  delete process.env.WABA_ID;
  let lidas = 0;
  const ler = async (fields) => { lidas++; assert.match(fields, /^currency,pricing_analytics\.start\(\d+\)\.end\(\d+\)\.granularity\(DAILY\)/); return respostaPricing(8); };
  assert.equal(await comBanco(supabase, db, () => custoReal.rodadaCustoReal({ ler, agora: AGORA })), null, 'sem WABA_ID não lê');
  assert.equal(lidas, 0);

  process.env.WABA_ID = '1449892593700901';
  const r = await comBanco(supabase, db, () => custoReal.rodadaCustoReal({ ler, agora: AGORA }));
  assert.equal(lidas, 1);
  assert.match(r.aviso, /difere/);
  const cfg = configDe(db);
  // Nomes exatos lidos pelo card do painel (Parte F).
  const { preco_medio_brl, estimado_brl, diferenca_pct, periodo, mensagens, atualizado_em } = cfg.custo_real;
  assert.deepEqual({ preco_medio_brl, estimado_brl, diferenca_pct, periodo, mensagens, atualizado_em },
    { preco_medio_brl: 0.44, estimado_brl: 0.344, diferenca_pct: 27.9, periodo: { de: '2026-11-24', ate: '2026-11-30' }, mensagens: 100, atualizado_em: AGORA.toISOString() });
  assert.deepEqual(cfg.orcamento, orcamento, 'preço configurado nunca muda sozinho');
  assert.ok(!db.tabelas.crm_qualidade, 'não mexe na tabela de qualidade (o painel usa a linha mais recente)');

  // getWabaInfo: GET na conta da env, só leitura.
  gets.length = 0;
  respostaGet = { id: '1449892593700901' };
  await wa.getWabaInfo('currency');
  respostaGet = null;
  assert.match(gets[0].url, /\/1449892593700901$/);
  assert.equal(gets[0].opts.params.fields, 'currency');
  delete process.env.WABA_ID;
  await assert.rejects(() => wa.getWabaInfo('currency'), /WABA_ID/);
});

// ── W6: WABA_DRY_RUN ───────────────────────────────────────────────────────────────────

test('W6: WABA_DRY_RUN=1 — nenhum envio sai para a Meta e os ids são wamid.DRYRUN.*', async () => {
  process.env.WABA_DRY_RUN = '1';
  wa.limparEnviosDryRun();
  posts.length = 0;
  const ids = [];
  const id = (r) => { ids.push(r.messages[0].id); return r; };
  id(await wa.sendText('31999990000', 'oi'));
  id(await wa.sendTemplate('31999990000', 'crm_oferta_followup', ['Ana', 'Dr. X', 'amanhã'], { numero: 'crm' }));
  id(await wa.sendButtons('31999990000', 'Lembrete', 'Sua consulta é amanhã'));
  id(await wa.sendAudioMessage('31999990000', Buffer.from('ogg')));
  id(await wa.sendDocument('31999990000', Buffer.from('%PDF'), 'orcamento.pdf', 'Seu orçamento'));
  id(await wa.reply('31999990000', 'resposta'));
  const ligacao = await callAction('call-1', 'accept', 'v=0');
  assert.equal(posts.length, 0, 'nada foi para a rede');
  assert.equal(ligacao.dry_run, true);
  for (const i of ids) assert.match(i, /^wamid\.DRYRUN\.[0-9a-f]{24}$/);
  assert.equal(new Set(ids).size, ids.length, 'ids diferentes');
  const reg = wa.enviosRegistradosDryRun();
  assert.equal(reg.filter(r => r.tipo === 'upload').length, 2, 'uploads de áudio e documento registrados');
  const tpl = reg.find(r => r.payload?.type === 'template');
  assert.equal(tpl.numero, 'crm');
  assert.equal(tpl.phone_number_id, CRM_ID);
  assert.equal(tpl.payload.template.name, 'crm_oferta_followup');
  // Pedir o número do CRM sem ele configurado continua sendo erro, mesmo no modo de teste.
  delete process.env.WABA_PHONE_NUMBER_ID_CRM;
  await assert.rejects(() => wa.sendText('31999990000', 'x', { numero: 'crm' }), /não configurado/);
  process.env.WABA_PHONE_NUMBER_ID_CRM = CRM_ID;
  delete process.env.WABA_DRY_RUN;
  await wa.sendText('31999990000', 'agora sim');
  assert.equal(posts.length, 1, 'sem a variável, envia normalmente');
});

test('W6: disparador em WABA_DRY_RUN grava o id falso e o status do webhook simulado funciona', async () => {
  process.env.WABA_DRY_RUN = '1';
  posts.length = 0;
  const db = banco({
    crm_contatos: [contato('dr1', '5531988860001', { etapa: 'na_fila' })],
    crm_disparos: [{ id: 'x1', contato_id: 'dr1', trilha: 'C1', template_nome: 'crm_checkup_2a5', variaveis: ['Ana', 'texto'], agendado_para: '2026-12-01' }],
  });
  disp.__resetDisparador();
  const r = await comBanco(supabase, db, () => disp.rodadaDisparador({ agora: () => AGORA, esperar: async () => {} }));
  assert.equal(r.enviados, 1);
  assert.equal(posts.length, 0);
  const d = db.tabelas.crm_disparos[0];
  assert.match(d.wa_message_id, /^wamid\.DRYRUN\./);
  await comBanco(supabase, db, () => crm.atualizarStatusDisparos([{ id: d.wa_message_id, status: 'delivered', timestamp: String(Math.floor(AGORA.getTime() / 1000)) }]));
  assert.equal(d.status, 'entregue');
  delete process.env.WABA_DRY_RUN;
});

// ── W7: importador e médicos duplicados ────────────────────────────────────────────────

test('W7: doctor_id por nome prefere o cadastro ativo e não excluído', () => {
  const r = criarResolverMedico([
    { id: 'rachel-antigo', full_name: 'RACHEL MATTOS', active: true, deleted_at: '2026-10-01T00:00:00Z' },
    { id: 'rachel', full_name: 'RACHEL MATTOS', active: true, deleted_at: null },
    { id: 'viriato-inativo', full_name: 'Dr. VIRIATO SOUZA', active: false, deleted_at: null },
    { id: 'viriato', full_name: 'VIRIATO SOUZA', active: true, deleted_at: null },
    { id: 'gilson', full_name: 'GILSON ARAUJO', active: true, deleted_at: null },
    { id: 'joao1', full_name: 'JOAO VICTOR SCOPEL', active: true, deleted_at: null },
    { id: 'joao2', full_name: 'JOAO VICTOR SCOPEL FILHO', active: true, deleted_at: null },
    { id: 'ana1', full_name: 'ANA LIMA', active: true, deleted_at: null },
    { id: 'ana2', full_name: 'ANA LIMA', active: true, deleted_at: null },
    { id: 'velho', full_name: 'FULANO ANTIGO', active: false, deleted_at: null },
  ]);
  assert.equal(r.achar('Dra. Rachel Mattos'), 'rachel');
  assert.equal(r.achar('Dr. Viriato'), 'viriato');
  assert.equal(r.achar('Dr. Gilson Araújo'), 'gilson');
  assert.equal(r.achar('Dr. João Victor Scopel'), 'joao1', 'dois ativos: vale o de nome exato');
  assert.equal(r.achar('Dra. Ana Lima'), null);
  assert.equal(r.motivo('Dra. Ana Lima'), 'ambiguo');
  assert.equal(r.achar('Dr. Fulano Antigo'), null);
  assert.equal(r.motivo('Dr. Fulano Antigo'), 'so_inativo');
  assert.equal(r.motivo('Dra. Ninguém'), 'nao_encontrado');
  assert.deepEqual(r.semDoctorId().map(x => x.nome).sort(), ['Dr. Fulano Antigo', 'Dra. Ana Lima', 'Dra. Ninguém']);
});

// ── W8: disparo preso em 'enviando' ────────────────────────────────────────────────────

test("W8: preso em 'enviando' com status da Meta → 'enviado' (com custo); sem sinal → 'falhou'", async () => {
  const desde = (min) => `enviando desde ${new Date(AGORA.getTime() - min * 60 * 1000).toISOString()}`;
  const base = { trilha: 'C1', template_nome: 'crm_checkup_2a5', status: 'enviando', agendado_para: '2026-12-01' };
  const db = banco({
    crm_contatos: [contato('e1', '5531977780001', { etapa: 'na_fila' }), contato('e2', '5531977780002', { etapa: 'na_fila' }), contato('e3', '5531977780003', { etapa: 'na_fila' }), contato('e4', '5531977780004', { etapa: 'na_fila' })],
    crm_disparos: [
      { id: 't1', contato_id: 'e1', ...base, motivo_status: desde(15), wa_message_id: 'wamid.meta1' },
      { id: 't2', contato_id: 'e2', ...base, motivo_status: desde(15) },
      { id: 't3', contato_id: 'e3', ...base, motivo_status: desde(15) },
      { id: 't4', contato_id: 'e4', ...base, motivo_status: desde(2) },
    ],
    crm_eventos: [{ id: 'ev1', contato_id: 'e2', disparo_id: 't2', tipo: 'entregue', descricao: 'Mensagem entregue' }],
  });
  const r = await comBanco(supabase, db, () => disp.recuperarTravados(AGORA, crm.CONFIG_PADRAO));
  assert.deepEqual(r, { enviados: 2, falhas: 1 });
  const porId = Object.fromEntries(db.tabelas.crm_disparos.map(d => [d.id, d]));
  assert.equal(porId.t1.status, 'enviado');
  assert.equal(porId.t1.custo_estimado, 0.344, 'entra no gasto do dia');
  assert.ok(porId.t1.enviado_em);
  assert.equal(porId.t2.status, 'enviado', 'evento de entrega do disparo conta como status da Meta');
  assert.equal(porId.t3.status, 'falhou');
  assert.equal(porId.t4.status, 'enviando', 'recente: ainda pode estar enviando');
  assert.equal(db.tabelas.crm_contatos.find(c => c.id === 'e1').etapa, 'enviado');
});

test("W8: status do webhook (número do CRM) para envio interrompido sem wa_message_id é adotado", async () => {
  const tel = '5531977780010';
  const reserva = `enviando desde ${new Date(Date.now() - 20 * 60 * 1000).toISOString()}`;
  const db = banco({
    crm_contatos: [contato('ad1', tel, { etapa: 'na_fila' })],
    crm_disparos: [{ id: 'a1', contato_id: 'ad1', trilha: 'R1', template_nome: 'crm_retorno_chegando', status: 'enviando', motivo_status: reserva, agendado_para: '2026-12-01' }],
  });
  const ts = String(Math.floor(Date.now() / 1000) - 15 * 60);
  const status = (extra) => ({ id: 'wamid.perdido', status: 'sent', timestamp: ts, recipient_id: tel, ...extra });
  await comBanco(supabase, db, async () => {
    // Resposta livre do agente (service) e status vindo do número da clínica: não adota.
    await webhookHandler(webhook('111', { statuses: [status({ pricing: { category: 'marketing' } })] }), res);
    await webhookHandler(webhook(CRM_ID, { statuses: [status({ id: 'wamid.servico', pricing: { category: 'service' } })] }), res);
    await esperarMicro();
  });
  assert.equal(db.tabelas.crm_disparos[0].status, 'enviando');
  assert.equal(db.tabelas.crm_disparos[0].wa_message_id ?? null, null);

  await comBanco(supabase, db, async () => {
    await webhookHandler(webhook(CRM_ID, { statuses: [status({ pricing: { category: 'marketing', billable: true } })] }), res);
    await esperarMicro();
  });
  const d = db.tabelas.crm_disparos[0];
  assert.equal(d.wa_message_id, 'wamid.perdido');
  assert.equal(d.status, 'enviado');
  assert.equal(d.custo_estimado, 0.344);
  assert.equal(db.tabelas.crm_contatos[0].etapa, 'enviado');
  assert.equal(db.tabelas.crm_contatos[0].trilha_atual, 'R1');
  // Depois disso o fluxo normal segue pelo wa_message_id.
  await comBanco(supabase, db, () => crm.atualizarStatusDisparos([{ id: 'wamid.perdido', status: 'read', timestamp: ts }], { canal: 'crm' }));
  assert.equal(d.status, 'lido');
});

// ── Integração com a Parte S: consulta 'faltou' nas ferramentas do agente ──────────────

test("faltou: buscar_consultas_paciente não lista; confirmar, remarcar e cancelar não mexem na falta", async () => {
  const tel = '5531966650001';
  const hoje = crm.agoraBRT().data;
  const futura = crm.somarDias(hoje, 5);
  const base = { patient_name: 'Ana Souza', patient_phone: tel, doctor_id: 'docZ', doctor_name: 'Dra. Z', specialty: 'Clínico Geral', time: '09:00:00', deleted_at: null };
  const db = banco({ appointments: [
    { id: 'fz1', ...base, date: hoje, status: 'faltou' },
    { id: 'ok1', ...base, date: futura, time: '10:00:00', status: 'agendado' },
  ] });
  const ctx = { patientPhone: tel, patientName: 'Ana' };
  await comBanco(supabase, db, async () => {
    const b = await executeTool('buscar_consultas_paciente', {}, ctx);
    assert.deepEqual(b.consultas.map(c => c.id), ['ok1']);
    for (const [ferramenta, args] of [
      ['confirmar_consulta', { appointment_id: 'fz1' }],
      ['remarcar_consulta', { appointment_id: 'fz1', nova_data: futura, novo_horario: '11:00' }],
      ['cancelar_consulta', { appointment_id: 'fz1' }],
    ]) {
      const r = await executeTool(ferramenta, args, ctx);
      assert.match(r.erro || '', /registrada como falta/, ferramenta);
    }
    // Consulta normal segue funcionando.
    assert.equal((await executeTool('confirmar_consulta', { appointment_id: 'ok1' }, ctx)).sucesso, true);
  });
  assert.equal(db.tabelas.appointments.find(a => a.id === 'fz1').status, 'faltou', 'registro da falta preservado');
  assert.equal(db.tabelas.appointments.length, 2, 'remarcar não criou consulta nova');
  assert.equal(db.tabelas.appointments.find(a => a.id === 'ok1').status, 'confirmado');
});

// ── E2E: rodada isolada do disparador (sandbox, só com WABA_DRY_RUN=1) ─────────────────

test('E2E: rodada isolada usa a config em memória, só os contatos de teste e não mexe na fila real', async () => {
  const db = banco({
    crm_config: [{ chave: 'pausas', valor: { global: true, trilhas: [], profissionais: [] } }],
    crm_contatos: [contato('sb1', '5511988000101', { etapa: 'na_fila' }), contato('real1', '5531988860009', { etapa: 'na_fila' })],
    crm_disparos: [
      { id: 's1', contato_id: 'sb1', trilha: 'C1', template_nome: 'crm_checkup_2a5', variaveis: ['Ana', 'x'], agendado_para: '2026-12-01', onda: 'e2e' },
      { id: 'r1', contato_id: 'real1', trilha: 'C1', template_nome: 'crm_checkup_2a5', variaveis: ['Bia', 'x'], agendado_para: '2026-12-01', onda: 'e2e' },
      { id: 'r2', contato_id: 'real1', trilha: 'C1', template_nome: 'crm_checkup_2a5', agendado_para: '2026-11-20', status: 'enviando', motivo_status: 'enviando desde 2026-11-20T10:00:00.000Z' },
    ],
  });
  const sandbox = { config: { pausas: { global: false, trilhas: [], profissionais: [] }, ondas_liberadas: ['e2e'] }, contatoIds: ['sb1'] };
  delete process.env.WABA_DRY_RUN;
  disp.__resetDisparador();
  await assert.rejects(() => comBanco(supabase, db, () => disp.rodadaDisparador({ agora: () => AGORA, esperar: async () => {}, sandbox })), /WABA_DRY_RUN/);
  process.env.WABA_DRY_RUN = '1';
  try {
    disp.__resetDisparador();
    await assert.rejects(() => comBanco(supabase, db, () => disp.rodadaDisparador({ agora: () => AGORA, esperar: async () => {}, sandbox: { config: sandbox.config } })), /contatoIds/);
    disp.__resetDisparador();
    const r = await comBanco(supabase, db, () => disp.rodadaDisparador({ agora: () => AGORA, esperar: async () => {}, sandbox }));
    assert.equal(r.enviados, 1);
    assert.deepEqual(statusDe(db), { s1: 'enviado', r1: 'pendente', r2: 'enviando' }, 'só o contato de teste; travado real intocado');
    assert.equal(configDe(db).pausas.global, true, 'a pausa geral do banco continua ligada');
    // Sem sandbox, a mesma fila respeita a pausa geral do banco.
    disp.__resetDisparador();
    const r2 = await comBanco(supabase, db, () => disp.rodadaDisparador({ agora: () => AGORA, esperar: async () => {} }));
    assert.equal(r2.motivo, 'pausa global');
  } finally {
    delete process.env.WABA_DRY_RUN;
  }
});
