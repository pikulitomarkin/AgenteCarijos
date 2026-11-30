// Testes unitários (sem banco e sem OpenAI): node --test tests/unit.test.mjs
import { test } from 'node:test';
import assert from 'node:assert/strict';

process.env.OPENAI_API_KEY ||= 'teste';
process.env.SUPABASE_URL ||= 'http://localhost';
process.env.SUPABASE_SERVICE_KEY ||= 'teste';

const { phoneVariants, samePhone, canonicalLocal, toWaPhone } = await import('../services/phone.js');
const { buscarExame, orcarExames, TABELA, preparoEfetivo } = await import('../services/exames.js');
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

test('tabela de exames: 116 itens, preparos P1-P4 e atendimento', () => {
  assert.equal(TABELA.itens.length, 116);
  assert.deepEqual(Object.keys(TABELA.preparos).sort(), ['P1', 'P2', 'P3', 'P4']);
  assert.match(TABELA.atendimento['Raio-X'].atencao, /menores de 10 anos/);
  for (const i of TABELA.itens) {
    assert.ok(i.exame && i.grupo);
    assert.ok(i.valor_particular == null || i.valor_particular >= (i.valor_convenio ?? 0));
  }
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
  assert.equal(o.itens.length, 1);
  assert.equal(o.nao_encontrados, undefined);
  assert.equal(o.ambiguos[0].detalhe_nao_consta, 'mapeamento cerebral');
  assert.deepEqual(o.fora_da_tabela, ['hemograma', 'eletrocardiograma de esforço']);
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

test('orçamento em PDF: formas de pagamento, nome do arquivo e PDF gerado', async () => {
  const { formasPagamento, nomeArquivo, gerarOrcamentoPdf } = await import('../services/orcamentoPdf.js');
  const f = formasPagamento(1663);
  assert.equal(f[0].valor, 1663);
  assert.ok(Math.abs(f[1].valor - 1701) < 1 && Math.abs(f[2].valor - 1748.56) < 1 && Math.abs(f[3].valor - 1835.63) < 1);
  assert.equal(f[3].parcela, Math.round(f[3].valor / 2 * 100) / 100);
  assert.equal(nomeArquivo('Maria Conceição d\'Ávila', '26/11/2026'), 'Orcamento-Carijos-Maria-Conceicao-d-Avila-26-11-2026.pdf');
  const orc = orcarExames(['Adenoides lateral', 'coluna lombossacra', 'Eletrocardiograma'], { convenio: false });
  const itens = orc.itens.map(i => ({ exame: i.exame, tipo: i.tipo, valor: i.valor_aplicado, preparo: /^P\d/.test(i.preparo) ? i.preparo.slice(0, 2) : null }));
  const pdf = await gerarOrcamentoPdf({ paciente: 'Teste', pagamento: 'Particular', itens, naoIncluidos: ['ultrassom'] });
  assert.equal(pdf.subarray(0, 4).toString(), '%PDF');
  assert.ok(pdf.length > 5000);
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
