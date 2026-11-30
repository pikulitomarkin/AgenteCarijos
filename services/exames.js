import { readFileSync } from 'fs';

/**
 * Tabela de exames da recepção (Raio-X, ECG, EEG, espirometria), extraída do PDF
 * "Tabela de Exames e Preparo - Recepção". Fonte única para orçamento e preparo:
 * para atualizar valores, gere de novo data/exames_carijos.json a partir da tabela nova.
 */
const TABELA = JSON.parse(readFileSync(new URL('../data/exames_carijos.json', import.meta.url), 'utf8'));
export { TABELA };

function norm(text) {
  return String(text || '')
    .normalize('NFD').replace(/[̀-ͯ]/g, '')
    .toLowerCase()
    .replace(/[^a-z0-9/+ ]/g, ' ')
    .replace(/\s+/g, ' ')
    .trim();
}

// Palavras que não ajudam a escolher o item (o paciente escreve "raio x do joelho").
const STOP = new Set(['de', 'do', 'da', 'dos', 'das', 'e', 'o', 'a', 'em', 'no', 'na', 'um', 'uma', 'para', 'pra',
  'exame', 'exames', 'raio', 'x', 'rx', 'raiox', 'radiografia', 'radiografias', 'rao', 'simples', 'ver', 'c/', 'com', 'ou',
  'quero', 'fazer', 'valor', 'preco', 'quanto', 'custa', 'orcamento',
  // Lado do corpo não muda o item da tabela ("joelho direito" = "joelho").
  'direito', 'direita', 'esquerdo', 'esquerda']);

// Formas como o paciente/pedido médico costuma escrever → palavra da tabela.
const SINONIMOS = {
  ecg: 'eletrocardiograma', eletro: 'eletrocardiograma', eletrocardiografia: 'eletrocardiograma',
  eeg: 'eletroencefalograma', eletroencefalografia: 'eletroencefalograma',
  espiro: 'espirometria', pfp: 'prova', broncodilatacao: 'broncodilatador', bd: 'broncodilatador',
  torax: 'torax', pulmao: 'torax', pulmoes: 'torax', peito: 'torax', thorax: 'torax',
  lombar: 'lombar', lombo: 'lombossacra', lombossacral: 'lombossacra',
  cervical: 'cervical', pescoco: 'pescoco', dorsal: 'dorsal', toracica: 'toracica',
  joelhos: 'joelho', pes: 'pe', maos: 'mao', punhos: 'punho', ombros: 'ombro', cotovelos: 'cotovelo',
  tornozelos: 'tornozelo', quadris: 'quadril', costela: 'costais', costelas: 'costais',
  seio: 'seios', sinusite: 'seios', cranio: 'cranio', cabeca: 'cranio',
  femur: 'femur', coxa: 'coxa', perna: 'perna', canela: 'tibia',
  calcanhar: 'calcaneo', dedos: 'quirodactilos', dedo: 'quirodactilos',
  incidencias: 'incidencias', obliquas: 'obliquas', obliqua: 'obliqua',
};

function tokens(text) {
  return norm(text).split(' ')
    .map(t => SINONIMOS[t] || t)
    .filter(t => t && !STOP.has(t));
}

function lev(a, b) {
  const dp = Array.from({ length: a.length + 1 }, (_, i) => [i, ...Array(b.length).fill(0)]);
  for (let j = 1; j <= b.length; j++) dp[0][j] = j;
  for (let i = 1; i <= a.length; i++) for (let j = 1; j <= b.length; j++) {
    dp[i][j] = a[i - 1] === b[j - 1] ? dp[i - 1][j - 1] : 1 + Math.min(dp[i - 1][j - 1], dp[i - 1][j], dp[i][j - 1]);
  }
  return dp[a.length][b.length];
}
function tokenHit(q, itemTokens) {
  return itemTokens.some(t => t === q || (q.length >= 4 && t.startsWith(q)) || (q.length >= 5 && t.length >= 5 && lev(q, t) <= 1));
}

const INDEX = TABELA.itens.map((item, idx) => ({
  idx,
  item,
  toks: tokens(`${item.exame} ${item.regiao || ''}`),
  nomeToks: tokens(item.exame.replace(/\(ver [^)]+\)/, '')),
}));

// O Guia Rápido diz que P1 vale para "abdome, bacia, quadril, sacroilíacas, coluna lombar,
// lombossacra, torácica, toracolombar e coluna total", mas alguns itens remissivos da tabela
// (ex: "Coluna lombar (ver coluna lombossacra)", "Foco L4 e L5") vieram como "Livre".
// Na dúvida vale o preparo: o paciente sem preparo perde a viagem.
const P1_RE = /abdome|bacia|quadril|sacroiliac|lombar|lombossacr|dorsolombar|toracolombar|toracica|dorsal|coluna total|panoramica da coluna|coluna vertebral|l4|pelve/;
export function preparoEfetivo(item) {
  if (item.preparo) return item.preparo;
  if (item.grupo === 'Raio-X' && P1_RE.test(norm(item.exame))) return 'P1';
  return null;
}

/** Formata um item da tabela para o agente (sem campos internos). */
export function formatItem(item, { convenio } = {}) {
  const codPreparo = preparoEfetivo(item);
  const preparo = codPreparo ? TABELA.preparos[codPreparo] : null;
  return {
    exame: item.exame,
    tipo: item.grupo,
    regiao: item.regiao || undefined,
    codigo_tuss: item.codigo_tuss || undefined,
    preparo: codPreparo ? `${codPreparo} – ${preparo.titulo}` : 'Livre (sem preparo)',
    valor_particular: item.valor_particular,
    valor_convenio: item.valor_convenio,
    valor_aplicado: convenio ? item.valor_convenio : item.valor_particular,
    valor_a_confirmar: item.valor_particular == null,
  };
}

/**
 * Procura na tabela o(s) item(ns) que correspondem ao que o paciente pediu.
 * Retorna os candidatos ordenados (o primeiro é o mais provável). Código TUSS bate direto.
 */
export function buscarExame(termo, limite = 6) {
  const codigo = String(termo || '').match(/\b(\d{8})\b/);
  if (codigo) {
    const porCodigo = INDEX.filter(x => x.item.codigo_tuss === codigo[1]);
    if (porCodigo.length) return porCodigo.slice(0, limite).map(x => ({ ...x, score: 1 }));
  }
  const q = tokens(termo);
  if (!q.length) return [];
  const todos = INDEX.map(x => {
    const hits = q.filter(t => tokenHit(t, x.toks)).length;
    const nomeHits = q.filter(t => tokenHit(t, x.nomeToks)).length;
    const extra = x.nomeToks.length - nomeHits;
    // Cobertura do pedido + desempate: preferir nome que bate mais e tem menos "sobras".
    // Nome do item inteiro coberto pelo pedido (ex: "RX tórax PA e perfil" = "Tórax PA e perfil"): é ele.
    const nomeCompleto = x.nomeToks.length > 0 && x.nomeToks.every(t => tokenHit(t, q) || q.some(qt => tokenHit(qt, [t])));
    const score = hits / q.length + (nomeCompleto ? 0.5 : 0) + nomeHits * 0.01 - extra * 0.001 - (x.item.ver ? 0.002 : 0);
    return { ...x, hits, score };
  });
  let scored = todos.filter(x => x.hits > 0 && x.hits / q.length >= 0.5);
  // Pedido com detalhe que a tabela não traz (ex: "eletroencefalograma com mapeamento cerebral"):
  // se o nome principal do exame bate, devolve as variações marcadas como parciais. Antes caía
  // em "não encontrado" e o agente dizia ao paciente que a clínica não tinha um exame da tabela.
  if (!scored.length) {
    scored = todos
      .filter(x => x.hits > 0 && x.nomeToks[0]?.length >= 5 && q.some(t => tokenHit(t, [x.nomeToks[0]])))
      .map(x => ({ ...x, parcial: true, faltou: q.filter(t => !tokenHit(t, x.toks)).join(' ') }));
  }
  scored.sort((a, b) => b.score - a.score);
  if (!scored.length) return [];
  // Só os que empatam (ou quase) com o melhor: são as variações do mesmo exame.
  const best = scored[0].score;
  return scored.filter(x => x.score >= best - 0.05).slice(0, limite);
}

/** Exames que a clínica NÃO faz por esta tabela — o agente orienta ligar. */
const FORA_DA_TABELA = /ultrass|ultra som|usg|doppler|tomograf|\btc\b|ressonanc|\brm\b|mamograf|densitometr|ecocardio|\beco\b|holter|\bmapa\b|endoscop|colonoscop|sangue|hemograma|laborat|glicemia|colesterol|urina|fezes|vitamina|tsh|papanicolau|preventivo|biopsia|ergometr|esforco|esteira|cintilograf|audiometr|tricoscop|patch/;

/**
 * Orçamento de uma lista de exames (texto livre ou nomes do pedido médico).
 * convenio: true se o paciente vai usar convênio (valor da coluna "Convênio"), senão particular.
 */
export function orcarExames(pedidos, { convenio = false } = {}) {
  const itens = [];
  const ambiguos = [];
  const naoEncontrados = [];
  const foraDaTabela = [];
  const termos = pedidos.map(p => String(p || '').trim()).filter(Boolean);
  for (const termo of termos) {
    if (FORA_DA_TABELA.test(norm(termo))) { foraDaTabela.push(termo); continue; }
    const achados = buscarExame(termo);
    if (!achados.length) { naoEncontrados.push(termo); continue; }
    if (achados[0].parcial) {
      // Nunca vira item com preço certo: o detalhe pedido não está na tabela, a recepção confirma.
      ambiguos.push({
        pedido: termo,
        detalhe_nao_consta: achados[0].faltou,
        obs: `A tabela tem este exame, mas não com "${achados[0].faltou}": diga ao paciente as opções da tabela com os valores e que esse detalhe do pedido a recepção confirma pelo (31) 3222-1000.`,
        opcoes: achados.map(a => formatItem(a.item, { convenio })),
      });
      continue;
    }
    const precos = new Set(achados.map(a => `${a.item.valor_convenio}|${a.item.valor_particular}|${a.item.preparo}`));
    if (achados.length === 1 || precos.size === 1) {
      itens.push({ pedido: termo, ...formatItem(achados[0].item, { convenio }) });
    } else {
      ambiguos.push({ pedido: termo, opcoes: achados.map(a => formatItem(a.item, { convenio })) });
    }
  }
  const total = itens.reduce((s, i) => s + (i.valor_aplicado || 0), 0);
  const grupos = new Set(itens.map(i => i.tipo).concat(ambiguos.flatMap(a => a.opcoes.map(o => o.tipo))));
  const codigosPreparo = new Set([...itens, ...ambiguos.flatMap(a => a.opcoes)].map(i => i.preparo.slice(0, 2)).filter(c => /^P\d$/.test(c)));
  return {
    pagamento: convenio ? 'convênio (valor da coluna Convênio da tabela)' : 'particular',
    itens,
    total: itens.length ? Number(total.toFixed(2)) : undefined,
    total_tem_item_a_confirmar: itens.some(i => i.valor_a_confirmar) || undefined,
    ambiguos: ambiguos.length ? ambiguos : undefined,
    nao_encontrados: naoEncontrados.length ? naoEncontrados : undefined,
    fora_da_tabela: foraDaTabela.length ? foraDaTabela : undefined,
    // Com vários pedidos o agente (sobretudo por voz) resumia e pulava algum; a lista explícita
    // lembra de responder cada um, inclusive os ambíguos e os que não estão na tabela.
    responda_todos: termos.length > 1 ? `Responda sobre os ${termos.length} pedidos, sem pular nenhum: ${termos.join('; ')}.` : undefined,
    preparos: [...codigosPreparo].map(c => ({ codigo: c, ...TABELA.preparos[c] })),
    sem_preparo_obs: [...grupos].length ? TABELA.sem_preparo : undefined,
    atendimento: [...grupos].map(g => ({ tipo: g, ...TABELA.atendimento[g] })),
    levar_no_dia: TABELA.levar_no_dia,
    orientacoes_chegada: TABELA.orientacoes_chegada,
    regra_pedido_medico: TABELA.regra_pedido_medico,
  };
}
