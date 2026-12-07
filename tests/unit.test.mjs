// Testes unitários (sem banco e sem OpenAI): node --test tests/unit.test.mjs
import { test } from 'node:test';
import assert from 'node:assert/strict';

process.env.OPENAI_API_KEY ||= 'teste';
process.env.SUPABASE_URL ||= 'http://localhost';
process.env.SUPABASE_SERVICE_KEY ||= 'teste';

const { phoneVariants, samePhone, canonicalLocal, toWaPhone } = await import('../services/phone.js');
const { buscarExame, orcarExames, TABELA, preparoEfetivo, codigoPreparo } = await import('../services/exames.js');
const { imagemComoTexto } = await import('../services/vision.js');
const { __test: agent } = await import('../services/aiAgent.js');
const { __test: webhook } = await import('../handlers/webhookHandler.js');

test('telefone: variantes com/sem 55 e com/sem 9º dígito', () => {
  assert.ok(samePhone('553182345678', '31982345678'));
  assert.ok(phoneVariants('31982345678').includes('553182345678'));
  assert.equal(canonicalLocal('553182345678'), '31982345678');
  assert.equal(toWaPhone('31982345678'), '5531982345678');
  assert.ok(!samePhone('31982345678', '31982345679'));
});

test('tabela de exames: 115 de imagem/complementares + 449 de laboratório, preparos e atendimento', () => {
  const lab = TABELA.itens.filter(i => i.grupo === 'Laboratório');
  const img = TABELA.itens.filter(i => i.grupo !== 'Laboratório');
  assert.equal(TABELA.itens.length, 564);
  assert.equal(img.length, 115);
  assert.equal(lab.length, 449);
  for (const c of ['P1', 'P2', 'P3', 'P4', 'J4', 'J8', 'CUR', 'URI', 'U24', 'FEZ', 'HOR', 'MED', 'PSA', 'ESP', 'GIN', 'LAB']) assert.ok(TABELA.preparos[c]?.orientacoes?.length, c);
  assert.match(TABELA.atendimento['Raio-X'].atencao, /menores de 10 anos/);
  assert.equal(TABELA.atendimento['Laboratório'].horario, 'Segunda a sábado, 7h às 10h');
  assert.match(TABELA.atendimento['Laboratório'].forma, /sem agendamento/i);
  for (const i of img) {
    assert.ok(i.exame && i.grupo);
    assert.ok(i.valor_particular == null || i.valor_particular >= (i.valor_convenio ?? 0));
  }
  for (const i of lab) {
    assert.ok(['Sangue e outros', 'Urina', 'Fezes'].includes(i.regiao), i.exame);
    assert.ok(TABELA.preparos[i.preparo], `${i.exame}: preparo ${i.preparo}`);
    assert.deepEqual(Object.keys(i.precos), ['dinheiro', 'debito', 'credito1x', 'credito2x']);
    assert.ok(i.precos.dinheiro > 0 && i.precos.credito2x >= i.precos.dinheiro, i.exame);
  }
  // A linha duplicada "Coluna toracolombar" 100/120 saiu: vale só 120/140.
  const toraco = TABELA.itens.filter(i => /^Coluna toracolombar/.test(i.exame));
  assert.deepEqual(toraco.map(i => [i.valor_convenio, i.valor_particular]), [[120, 140]]);
});

const melhor = (q) => buscarExame(q)[0]?.item;
test('busca de exame: nome exato, sinônimos e código TUSS', () => {
  assert.equal(melhor('RX TÓRAX PA E PERFIL').exame, 'Tórax PA e perfil');
  assert.equal(melhor('raio x tórax PA').exame, 'Tórax PA');
  assert.equal(melhor('ECG').exame, 'Eletrocardiograma');
  assert.equal(melhor('eletro').exame, 'Eletrocardiograma');
  assert.equal(melhor('eletroencefalograma sono').exame, 'Eletroencefalograma sono e vigília');
  assert.equal(melhor('espirometria com broncodilatador').exame, 'Espirometria com broncodilatador');
  assert.equal(melhor('32040067').exame, 'Joelho AP lateral');
  assert.equal(melhor('RX COLUNA LOMBO-SACRA AP + PERFIL').exame, 'Coluna lombossacra AP perfil');
  assert.equal(buscarExame('xyzabc').length, 0);
});

test('busca de exame: pedido genérico traz as variações (ambíguo)', () => {
  const joelho = buscarExame('raio x do joelho');
  assert.ok(joelho.length > 1);
  assert.ok(joelho.every(x => /joelho/i.test(x.item.exame)));
});

test('orçamento: total, preparo, fora da tabela e convênio', () => {
  const o = orcarExames(['RX tórax PA e perfil', 'Eletrocardiograma', 'ultrassom de abdome'], { convenio: false });
  assert.equal(o.itens.length, 2);
  assert.equal(o.total, 100 + 60);
  assert.deepEqual(o.fora_da_tabela, ['ultrassom de abdome']);
  assert.ok(o.atendimento.some(a => /ordem de chegada/.test(a.forma)));
  const c = orcarExames(['Eletrocardiograma'], { convenio: true });
  assert.equal(c.total, 40);
  const lombar = orcarExames(['coluna lombossacra'], { convenio: false });
  assert.ok(lombar.preparos.some(p => p.codigo === 'P1'));
  const eeg = orcarExames(['eletroencefalograma sono e vigília']);
  assert.ok(eeg.preparos.some(p => p.codigo === 'P3'));
});

test('busca de exame: detalhe fora da tabela não some (ligação do João, 24/11)', () => {
  // "com mapeamento cerebral" derrubava a cobertura para 1/3 e o EEG voltava "não encontrado".
  const eeg = buscarExame('Eletroencefalograma com mapeamento cerebral');
  assert.ok(eeg.length >= 2 && eeg.every(x => x.parcial && /Eletroencefalograma/.test(x.item.exame)));
  assert.equal(eeg[0].faltou, 'mapeamento cerebral');
  assert.equal(buscarExame('mapeamento cerebral').length, 0);
  assert.ok(buscarExame('raio x do joelho direito com carga').every(x => /joelho/i.test(x.item.exame)));

  const o = orcarExames(['Eletrocardiograma', 'Eletroencefalograma com mapeamento cerebral', 'hemograma', 'eletrocardiograma de esforço']);
  // Hemograma agora está na tabela (laboratório).
  assert.deepEqual(o.itens.map(i => i.exame), ['Eletrocardiograma', 'HEMOGRAMA COMPLETO']);
  assert.equal(o.nao_encontrados, undefined);
  assert.equal(o.ambiguos[0].detalhe_nao_consta, 'mapeamento cerebral');
  assert.deepEqual(o.fora_da_tabela, ['eletrocardiograma de esforço']);
  assert.match(o.responda_todos, /4 pedidos/);
  assert.equal(orcarExames(['Eletrocardiograma']).responda_todos, undefined);
});

test('preparo: itens remissivos de coluna lombar herdam o P1 do guia', () => {
  const item = TABELA.itens.find(i => i.exame === 'Coluna lombar (ver coluna lombossacra)');
  assert.equal(item.preparo, null);
  assert.equal(preparoEfetivo(item), 'P1');
  assert.equal(preparoEfetivo(TABELA.itens.find(i => i.exame === 'Tórax PA')), null);
});

test('imagem vira texto para o agente', () => {
  const t = imagemComoTexto({ tipo: 'pedido_medico', legivel: true, exames: ['RX tórax', 'ECG'], paciente: 'Fulano' }, 'quanto fica?');
  assert.match(t, /IMAGEM/);
  assert.match(t, /RX tórax; ECG/);
  assert.match(t, /quanto fica/);
});

test('agradecimento/ok é resposta curta; pergunta não', () => {
  for (const t of ['Ok', '👍🏽', 'Obrigada!!', 'Ok obrigado 👍', 'Tá bom']) assert.ok(agent.isPureAck(t), t);
  for (const t of ['Sim', 'Tudo bem?', 'Qual valor?', 'Não obrigado']) assert.ok(!agent.isPureAck(t), t);
});

test('resposta sem markdown e sem vazar instruções', () => {
  const r = agent.sanitizeAnswer('Horários:\n- 8h\n- 9h\n- 10h\nQual prefere? **ok**');
  assert.doesNotMatch(r, /^\s*-\s/m);
  assert.doesNotMatch(r, /\*\*/);
  assert.match(agent.sanitizeAnswer('PARE de tentar ferramentas'), /3222-1000/);
});

test('detecta retorno e exames fora da tabela', () => {
  assert.ok(agent.RETURN_RE.test('quero marcar o retorno com a dra'));
  assert.ok(!agent.RETURN_RE.test('quero marcar consulta'));
  assert.ok(agent.EXAM_RE.test('quanto é o ultrassom?'));
  assert.ok(!agent.EXAM_RE.test('quanto é o raio x do joelho?'));
  // Laboratório está na tabela: não trava a conversa como "fora da tabela".
  for (const t of ['quanto é o hemograma?', 'exame de sangue', 'vitamina D', 'laboratório abre sábado?']) assert.ok(!agent.EXAM_RE.test(t), t);
});

test('robôs de outras empresas são ignorados', () => {
  const ig = webhook.shouldIgnoreInbound;
  assert.ok(ig('5511000000001', 'Por favor, selecione uma das opções da lista que lhe foi enviada.'));
  assert.ok(ig('5511000000001', 'qualquer coisa')); // número fica silenciado depois disso
  assert.ok(ig('5511000000002', '𝐍𝐨 𝐦𝐨𝐦𝐞𝐧𝐭𝐨 𝐧𝐚𝐨 𝐞𝐬𝐭𝐚𝐦𝐨𝐬 𝐝𝐢𝐬𝐩𝐨𝐧𝐢𝐯𝐞𝐢𝐬'));
  assert.equal(ig('5511000000003', 'Quero marcar uma consulta'), null);
});

// ── Atendimento humano (aba Conversas) ───────────────────────────────────────
// Sem banco: o cliente do Supabase é trocado por um falso que registra as operações.
const { supabase } = await import('../services/supabase.js');
const atendimento = await import('../services/atendimento.js');
const { processAgentMessage } = await import('../services/aiAgent.js');
const { executeTool } = await import('../services/aiTools.js');
const { idleLimitFor } = await import('../jobs/conversationIdle.js');

function fakeSupabase(responder) {
  const calls = [];
  const from = (table) => {
    const q = { table, op: 'select', payload: null, filtros: [] };
    const builder = new Proxy({}, {
      get(_t, prop) {
        if (prop === 'then') {
          calls.push(q);
          const r = responder(q) || { data: null, error: null };
          return (res, rej) => Promise.resolve(r).then(res, rej);
        }
        if (prop === 'insert' || prop === 'update' || prop === 'delete') {
          return (payload) => { q.op = prop; q.payload = payload; return builder; };
        }
        return (...args) => { q.filtros.push([prop, ...args]); return builder; };
      },
    });
    return builder;
  };
  return { from, calls };
}

async function comSupabaseFalso(responder, fn) {
  const original = supabase.from;
  const fake = fakeSupabase(responder);
  supabase.from = fake.from;
  try { await fn(fake.calls); } finally { supabase.from = original; }
}

const filtroDe = (q, nome, campo) => q.filtros.find(f => f[0] === nome && f[1] === campo);

test('atendimento: estados da equipe e janela de 24 h', () => {
  assert.ok(atendimento.isHumanMode({ atendimento_status: 'aguardando' }));
  assert.ok(atendimento.isHumanMode({ atendimento_status: 'em_atendimento' }));
  assert.ok(!atendimento.isHumanMode({ atendimento_status: 'encerrado' }));
  assert.ok(!atendimento.isHumanMode({ atendimento_status: null }));
  const agora = Date.parse('2026-11-25T12:00:00Z');
  assert.ok(atendimento.janelaAberta('2026-11-24T12:30:00Z', agora));
  assert.ok(!atendimento.janelaAberta('2026-11-24T11:59:00Z', agora));
  assert.ok(!atendimento.janelaAberta(null, agora));
});

test('inatividade: conversa com a equipe não fecha; lembrete e devolvida são longas', () => {
  assert.equal(idleLimitFor({ atendimento_status: 'aguardando', context: {} }), null);
  assert.equal(idleLimitFor({ atendimento_status: 'em_atendimento', context: { reminder: true } }), null);
  assert.equal(idleLimitFor({ atendimento_status: null, context: {} }), 5 * 60 * 1000);
  assert.equal(idleLimitFor({ atendimento_status: 'encerrado', context: {} }), 5 * 60 * 1000);
  assert.equal(idleLimitFor({ atendimento_status: null, context: { reminder: true } }), 24 * 60 * 60 * 1000);
  assert.equal(idleLimitFor({ atendimento_status: null, context: { devolvida_em: '2026-11-25T12:00:00Z' } }), 24 * 60 * 60 * 1000);
});

for (const status of ['aguardando', 'em_atendimento']) {
  test(`IA não responde quando a conversa está ${status} (só grava a mensagem)`, async () => {
    const conv = { id: 'conv-1', patient_phone: '5511988000001', status: 'ativa', context: {}, atendimento_status: status };
    await comSupabaseFalso((q) => {
      // findHumanConversation: select em ai_conversations filtrando atendimento_status
      if (q.table === 'ai_conversations' && q.op === 'select' && filtroDe(q, 'in', 'atendimento_status')) return { data: conv, error: null };
      return { data: null, error: null };
    }, async (calls) => {
      const resposta = await processAgentMessage({ patientPhone: '5511988000001', patientName: null, userText: 'Alguém aí?' });
      assert.equal(resposta, null);
      const inserts = calls.filter(q => q.table === 'ai_messages' && q.op === 'insert');
      assert.equal(inserts.length, 1, 'grava só a mensagem do paciente');
      assert.deepEqual(
        { conversation_id: inserts[0].payload.conversation_id, role: inserts[0].payload.role, sender_type: inserts[0].payload.sender_type },
        { conversation_id: 'conv-1', role: 'user', sender_type: 'paciente' },
      );
      const upd = calls.find(q => q.table === 'ai_conversations' && q.op === 'update');
      assert.ok(upd?.payload?.last_message_at, 'atualiza last_message_at');
      assert.ok(!calls.some(q => q.table === 'ai_audit_log'), 'nenhuma ferramenta executada');
    });
  });
}

test('transferir_atendente no chat marca a conversa atual como aguardando', async () => {
  const conv = { id: 'conv-2', patient_phone: '5511988000002', status: 'ativa', context: {}, atendimento_status: null, atendimento_eventos: [] };
  await comSupabaseFalso((q) => {
    if (q.table === 'ai_conversations' && q.op === 'select' && filtroDe(q, 'eq', 'id')) return { data: conv, error: null };
    return { data: null, error: null };
  }, async (calls) => {
    const out = await executeTool('transferir_atendente', { motivo: 'pediu atendente', resumo: 'Quer falar sobre reembolso.' },
      { patientPhone: '5511988000002', patientName: null, conversationId: 'conv-2', canal: 'chat' });
    assert.equal(out.sucesso, true);
    const upd = calls.find(q => q.table === 'ai_conversations' && q.op === 'update');
    assert.equal(upd.payload.atendimento_status, 'aguardando');
    assert.equal(upd.payload.atendimento_canal, 'chat');
    assert.equal(upd.payload.atendimento_resumo, 'Quer falar sobre reembolso.');
    assert.equal(upd.payload.atendimento_eventos.at(-1).acao, 'transferida');
  });
});

test('transferir_atendente na ligação cria a conversa na fila marcada como voz', async () => {
  await comSupabaseFalso(() => ({ data: null, error: null }), async (calls) => {
    const out = await executeTool('transferir_atendente', { motivo: 'pediu atendente', resumo: 'Quer remarcar exame.' },
      { patientPhone: '5511988000003', patientName: null });
    assert.equal(out.sucesso, true);
    assert.match(out.orientacao, /retornar o contato/);
    const ins = calls.find(q => q.table === 'ai_conversations' && q.op === 'insert');
    assert.equal(ins.payload.atendimento_status, 'aguardando');
    assert.equal(ins.payload.atendimento_canal, 'voz');
    assert.equal(ins.payload.context.canal, 'voz');
  });
});

test('ferramenta transferir_atendente está nas TOOLS (chat e voz)', async () => {
  const { TOOLS } = await import('../services/aiTools.js');
  const t = TOOLS.find(x => x.function.name === 'transferir_atendente');
  assert.ok(t);
  assert.deepEqual(t.function.parameters.required, ['motivo', 'resumo']);
});

test('orçamento em PDF: imagem tem o mesmo valor em todas as formas; nome do arquivo e PDF gerado', async () => {
  const { formasPagamento, resumoOrcamento, nomeArquivo, gerarOrcamentoPdf } = await import('../services/orcamentoPdf.js');
  assert.equal(nomeArquivo('Maria Conceição d\'Ávila', '26/11/2026'), 'Orcamento-Carijos-Maria-Conceicao-d-Avila-26-11-2026.pdf');
  const orc = orcarExames(['Adenoides lateral', 'coluna lombossacra', 'Eletrocardiograma'], { convenio: false });
  const itens = orc.itens.map(i => ({ exame: i.exame, tipo: i.tipo, valor: i.valor_aplicado, preparo: codigoPreparo(i.preparo) }));
  assert.deepEqual(itens.map(i => i.preparo), [null, 'P1', null]);
  // Sem laboratório: o total é o mesmo em dinheiro, débito e crédito (saiu a regra de % aproximados).
  const f = formasPagamento(itens);
  assert.deepEqual(f.map(x => x.forma), ['Dinheiro/PIX', 'Débito', 'Crédito 1x', 'Crédito 2x']);
  assert.ok(f.every(x => x.valor === 210));
  assert.equal(f[3].parcela, 105);
  // R$ 210 em dinheiro/PIX (acima de R$ 200): até 15%.
  assert.equal(resumoOrcamento(itens).linha_desconto, 'Na recepção, este orçamento pode ter até 15% de desconto');
  const pdf = await gerarOrcamentoPdf({ paciente: 'Teste', pagamento: 'Particular', itens, naoIncluidos: ['ultrassom'] });
  assert.equal(pdf.subarray(0, 4).toString(), '%PDF');
  assert.ok(pdf.length > 5000);
});

test('orçamento em PDF: laboratório com valor por forma, preparos do laboratório e linha de desconto', async () => {
  const { formasPagamento, resumoOrcamento, gerarOrcamentoPdf } = await import('../services/orcamentoPdf.js');
  const { FORMAS_TABELA } = await import('../services/precosExames.js');
  const orc = orcarExames(['RX tórax PA e perfil', 'hemograma', 'glicose', 'TSH', 'urina tipo 1']);
  const itens = orc.itens.map(i => ({ exame: i.exame, tipo: i.tipo, valor: i.valor_aplicado, preparo: codigoPreparo(i.preparo),
    precos: i.valores_por_forma ? FORMAS_TABELA.map(x => i.valores_por_forma[x]) : undefined }));
  assert.deepEqual(itens.map(i => i.preparo), [null, 'J4', 'J8', 'J4', 'URI']);
  const f = formasPagamento(itens);
  // Tórax 100 (igual em todas) + hemograma 15/15/15,96/16,93 + glicemia 10/10/10,64/11,29 + TSH 18/19/19,15/20,31 + urina 13/13/13,83/14,67
  assert.deepEqual(f.map(x => x.valor), [156, 157, 159.58, 163.2]);
  assert.equal(f[3].parcela, 81.6);
  const r = resumoOrcamento(itens);
  assert.equal(r.desconto_max_pct, 10);
  assert.equal(r.linha_desconto, 'Na recepção, este orçamento pode ter até 10% de desconto');
  // Até R$ 100 em dinheiro/PIX não tem desconto: sem linha no PDF.
  assert.equal(resumoOrcamento(itens.slice(1)).linha_desconto, null);
  const pdf = await gerarOrcamentoPdf({ paciente: 'Teste Lab', pagamento: 'Particular', itens, avisos: ['Laboratório: valores da tabela particular.'] });
  assert.equal(pdf.subarray(0, 4).toString(), '%PDF');
  assert.ok(pdf.length > 8000);
});

test('ferramenta enviar_orcamento_pdf exige exames e nome do paciente', async () => {
  const { TOOLS, executeTool } = await import('../services/aiTools.js');
  const t = TOOLS.find(x => x.function.name === 'enviar_orcamento_pdf');
  assert.ok(t);
  assert.deepEqual(t.function.parameters.required, ['exames', 'nome_paciente']);
  const semNome = await executeTool('enviar_orcamento_pdf', { exames: ['Adenoides lateral'] }, { patientPhone: '5531999999999' });
  assert.match(semNome.erro, /nome/);
  const foraTabela = await executeTool('enviar_orcamento_pdf', { exames: ['ultrassom abdome'], nome_paciente: 'X' }, { patientPhone: '5531999999999' });
  assert.match(foraTabela.erro, /Nenhum/);
});

// ── Laboratório (catálogo da aba Gestão) ─────────────────────────────────────

test('busca de laboratório: sinônimos do sistema da clínica', () => {
  const casos = {
    hemograma: 'HEMOGRAMA COMPLETO', glicose: 'GLICEMIA DE JEJUM', glicemia: 'GLICEMIA DE JEJUM', TSH: 'TSH ULTRA SENSÍVEL',
    tgo: 'TRANSAMINASE OXALACÉTICA - AST/TGO', ast: 'TRANSAMINASE OXALACÉTICA - AST/TGO', tgp: 'TRANSAMINASE PIRÚVICA - ALT/TGP',
    eas: 'URINA ROTINA', 'urina tipo 1': 'URINA ROTINA', 'exame de urina': 'URINA ROTINA', epf: 'PARASITOLÓGICO DE FEZES',
    'parasitológico de fezes': 'PARASITOLÓGICO DE FEZES', 'vitamina d': '25-HIDROXIVITAMINA D', 'vitamina D3': '25-HIDROXIVITAMINA D',
    b12: 'VITAMINA B12', 'vitamina b12': 'VITAMINA B12', pcr: 'PROTEÍNA C REATIVA', vhs: 'VELOCIDADE DE HEMOSSEDIMENTACÃO - VHS',
    'perfil lipídico': 'LIPIDOGRAMA', 'hemoglobina glicada': 'HEMOGLOBINA GLICADA', papanicolau: 'CITOLOGIA ONCÓTICA',
    'ácido úrico': 'ÁCIDO ÚRICO', bilirrubinas: 'BILIRRUBINA TOTAL E FRAÇOES', 'V.D.R.L.': 'V.D.R.L.',
  };
  for (const [q, nome] of Object.entries(casos)) {
    const r = buscarExame(q);
    assert.equal(r[0]?.item.exame, nome, q);
    assert.equal(r[0].decisao, 'unico', q);
  }
  // Imagem continua com preferência quando o pedido é de Raio-X/complementar.
  assert.equal(melhor('ECG').exame, 'Eletrocardiograma');
  assert.equal(melhor('raio x tórax PA').exame, 'Tórax PA');
  // Variações com preços diferentes: o agente pergunta qual está no pedido.
  assert.equal(buscarExame('beta hcg')[0].decisao, 'ambiguo');
  assert.equal(buscarExame('colesterol')[0].decisao, 'ambiguo');
  // Pedido genérico: não escolhe exame.
  assert.equal(buscarExame('exame de sangue')[0].decisao, 'categoria');
});

test('busca: todo nome da tabela acha o próprio item', () => {
  for (const it of TABELA.itens) {
    const r = buscarExame(it.exame);
    const ok = r.some(x => x.item.exame === it.exame && JSON.stringify(x.item.precos) === JSON.stringify(it.precos) && x.item.valor_particular === it.valor_particular);
    assert.ok(ok, `${it.exame} → ${r.slice(0, 3).map(x => x.item.exame).join(' | ')}`);
  }
});

test('orçamento de laboratório: vários exames num item, valor por forma, preparo e horário da coleta', () => {
  const o = orcarExames(['hemograma, glicose e TSH']);
  assert.deepEqual(o.itens.map(i => i.exame), ['HEMOGRAMA COMPLETO', 'GLICEMIA DE JEJUM', 'TSH ULTRA SENSÍVEL']);
  assert.equal(o.total, 43);
  assert.deepEqual(o.formas_pagamento.map(f => [f.forma, f.total]), [['Dinheiro/PIX', 43], ['Débito', 44], ['Crédito 1x', 45.75], ['Crédito 2x', 48.53]]);
  assert.deepEqual(o.itens[2].valores_por_forma, { 'Dinheiro/PIX': 18, 'Débito': 19, 'Crédito 1x': 19.15, 'Crédito 2x': 20.31 });
  assert.equal(o.desconto.maximo_pct, 0);
  assert.deepEqual(o.preparos.map(p => p.codigo), ['J4', 'J8']);
  assert.match(o.obs_preparo_laboratorio, /jejum maior \(8 horas\)/);
  assert.deepEqual(o.atendimento, [{ tipo: 'Laboratório', forma: 'Coleta sem agendamento – por ordem de chegada', horario: 'Segunda a sábado, 7h às 10h', atencao: TABELA.atendimento['Laboratório'].atencao }]);
  assert.ok(!o.orientacoes_chegada.some(x => /Raio-X|metal/.test(x)));

  const t = orcarExames(['tgo e tgp']);
  assert.deepEqual(t.itens.map(i => i.exame), ['TRANSAMINASE OXALACÉTICA - AST/TGO', 'TRANSAMINASE PIRÚVICA - ALT/TGP']);
  assert.equal(t.total, 20);
  // Nome de Raio-X com "e" não é dividido.
  assert.deepEqual(orcarExames(['Tórax PA e perfil']).itens.map(i => i.exame), ['Tórax PA e perfil']);
  // Genérico vira pergunta, não item.
  const g = orcarExames(['exame de sangue']);
  assert.equal(g.itens.length, 0);
  assert.equal(g.ambiguos[0].generico, true);
});

test('orçamento misto: imagem com o mesmo valor em todas as formas, laboratório sempre particular, desconto da regra', () => {
  const o = orcarExames(['RX tórax PA e perfil', 'coluna lombossacra', 'Eletrocardiograma', 'hemograma'], { convenio: true });
  assert.deepEqual(o.itens.map(i => i.valor_aplicado), [80, 60, 40, 15]);
  assert.deepEqual(o.formas_pagamento.map(f => f.total), [195, 195, 195.96, 196.93]);
  assert.equal(o.desconto.maximo_pct, 10);
  assert.match(o.desconto.texto, /^Na recepção, este orçamento pode ter até 10% de desconto/);
  assert.match(o.laboratorio_convenio, /tabela particular.*recepção/);
  assert.deepEqual(o.atendimento.map(a => a.tipo).sort(), ['Exames complementares', 'Laboratório', 'Raio-X']);
  // Só imagem: o texto deixa claro que a forma de pagamento não muda o valor.
  assert.match(orcarExames(['Eletrocardiograma']).formas_pagamento, /mesmo valor/);
});

test('regra de desconto: faixas e cópia fiel das regras do site', async () => {
  const p = await import('../services/precosExames.js');
  const casos = [[0, 0], [100, 0], [100.01, 5], [150, 5], [150.5, 10], [200, 10], [201, 15], [500, 15], [500.01, 20], [2000, 20]];
  for (const [v, pct] of casos) assert.equal(p.descontoMaximo(v), pct, String(v));
  assert.deepEqual(TABELA.regra_desconto.faixas, [{ acima_de: 500, ate_pct: 20 }, { acima_de: 200, ate_pct: 15 }, { acima_de: 150, ate_pct: 10 }, { acima_de: 100, ate_pct: 5 }]);
  const lab = TABELA.itens.find(i => i.codigo_lab === 'TSH');
  const rx = TABELA.itens.find(i => i.exame === 'Tórax PA e perfil');
  assert.deepEqual([0, 1, 2, 3].map(forma => p.precoItem(lab, { forma })), [18, 19, 19.15, 20.31]);
  assert.deepEqual([0, 1, 2, 3].map(forma => p.precoItem(rx, { forma })), [100, 100, 100, 100]);
  assert.equal(p.precoItem(rx, { convenio: true, forma: 3 }), 80);
  assert.equal(p.precoItem(lab, { convenio: true }), 18, 'laboratório é sempre particular');

  // No repositório de desenvolvimento (site ao lado), compara com api/_lib/gestao/precos.js e o catálogo.
  const { existsSync, readFileSync } = await import('fs');
  const site = new URL('../../api/_lib/gestao/', import.meta.url);
  if (!existsSync(new URL('precos.js', site))) return;
  const sitePrecos = await import(new URL('precos.js', site).href);
  for (let v = 0; v <= 700; v += 0.5) assert.equal(p.descontoMaximo(v), sitePrecos.descontoMaximo(v), String(v));
  const cat = JSON.parse(readFileSync(new URL('catalogo.json', site), 'utf8'));
  const amostra = cat.itens.filter((_, k) => k % 7 === 0);
  for (const tabela of ['pt', 'cv']) {
    const esperado = sitePrecos.valoresPorForma(amostra, { tabela });
    const nosso = p.totaisPorForma(amostra.map(c => {
      const w = TABELA.itens.find(i => i.exame === c.nome && (c.tipo === 'lab' ? i.codigo_lab === c.codigo : i.grupo !== 'Laboratório'));
      return { valor: p.precoItem(w, { convenio: tabela === 'cv' }), precos: w.precos ? [0, 1, 2, 3].map(forma => p.precoItem(w, { forma })) : undefined };
    }));
    assert.deepEqual(nosso.formas.map(f => f.total), esperado.formas.map(f => f.total), tabela);
    assert.equal(nosso.desconto_max_pct, esperado.max, tabela);
  }
});

test('data/exames_carijos.json está em dia com o catálogo do site (quando o site está ao lado)', async () => {
  const { existsSync } = await import('fs');
  if (!existsSync(new URL('../../api/_lib/gestao/catalogo.json', import.meta.url))) return;
  const { execFileSync } = await import('child_process');
  const saida = execFileSync(process.execPath, [new URL('../scripts/exames-do-catalogo.mjs', import.meta.url).pathname, '--conferir'], { encoding: 'utf8' });
  assert.match(saida, /em dia com o catálogo/);
});

test('ferramentas: orçamento e PDF só de laboratório não precisam do convênio (nem do banco)', async () => {
  const { executeTool } = await import('../services/aiTools.js');
  const { mkdtempSync, readdirSync, rmSync } = await import('fs');
  const { tmpdir } = await import('os');
  const orc = await executeTool('orcar_exames', { exames: ['hemograma', 'TSH'], convenio: 'Unimed' }, { patientPhone: '5531999990001' });
  assert.equal(orc.total, 33);
  assert.match(orc.pagamento, /tabela particular/);
  assert.match(orc.laboratorio_convenio, /confirmada na recepção/);
  assert.equal(orc.formas_pagamento.length, 4);

  const dir = mkdtempSync(`${tmpdir()}/orc-pdf-`);
  const antes = process.env.ORCAMENTO_PDF_TESTE_DIR;
  process.env.ORCAMENTO_PDF_TESTE_DIR = dir;
  try {
    const out = await executeTool('enviar_orcamento_pdf', { exames: ['RX tórax PA e perfil', 'hemograma', 'glicose', 'TSH', 'urina tipo 1'], nome_paciente: 'Paciente Teste Lab', convenio: 'Particular' }, { patientPhone: '5531999990002' });
    assert.equal(out.sucesso, true);
    assert.equal(out.total_dinheiro_pix, 'R$ 156,00');
    assert.deepEqual(out.formas_pagamento, ['Dinheiro/PIX: R$ 156,00', 'Débito: R$ 157,00', 'Crédito 1x: R$ 159,58', 'Crédito 2x: R$ 163,20 (2x de R$ 81,60)']);
    assert.match(out.desconto_na_recepcao, /até 10%/);
    assert.ok(out.exames_no_pdf.includes('HEMOGRAMA COMPLETO: R$ 15,00 (dinheiro/PIX)'));
    assert.equal(readdirSync(dir).length, 1);
  } finally {
    if (antes === undefined) delete process.env.ORCAMENTO_PDF_TESTE_DIR; else process.env.ORCAMENTO_PDF_TESTE_DIR = antes;
    rmSync(dir, { recursive: true, force: true });
  }
});
