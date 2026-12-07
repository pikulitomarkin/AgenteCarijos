import { readFileSync } from 'fs';
import { precoItem, ehLaboratorio, FORMAS_TABELA, totaisPorForma, textoDesconto } from './precosExames.js';

/**
 * Tabela de exames da clínica: Raio-X, complementares (ECG, EEG, espirometria) e laboratório
 * (sangue, urina e fezes). Fonte única para orçamento e preparo. Gerada a partir do catálogo da
 * aba Gestão do site por scripts/exames-do-catalogo.mjs — para atualizar valores, rode o script.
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

// ───────────────────────── Raio-X e complementares ─────────────────────────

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

const INDEX = TABELA.itens.filter(item => !ehLaboratorio(item)).map((item, idx) => ({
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

/** Código do preparo a partir do texto de formatItem ("J8 – Sangue – jejum de 8 horas" → "J8"). */
export function codigoPreparo(textoPreparo) {
  const cod = String(textoPreparo || '').split(' – ')[0].trim();
  return TABELA.preparos[cod] ? cod : null;
}

/** Formata um item da tabela para o agente (sem campos internos). */
export function formatItem(item, { convenio } = {}) {
  const codPreparo = preparoEfetivo(item);
  const preparo = codPreparo ? TABELA.preparos[codPreparo] : null;
  const textoPreparo = codPreparo ? `${codPreparo} – ${preparo.titulo}` : 'Livre (sem preparo)';
  if (ehLaboratorio(item)) {
    const valores = {};
    FORMAS_TABELA.forEach((f, k) => { valores[f] = precoItem(item, { forma: k }); });
    return {
      exame: item.exame,
      tipo: item.grupo,
      regiao: item.regiao,
      codigo_lab: item.codigo_lab || undefined,
      preparo: textoPreparo,
      valor_aplicado: precoItem(item, { forma: 0 }),
      valores_por_forma: valores,
      valor_a_confirmar: precoItem(item, { forma: 0 }) == null,
    };
  }
  return {
    exame: item.exame,
    tipo: item.grupo,
    regiao: item.regiao || undefined,
    codigo_tuss: item.codigo_tuss || undefined,
    preparo: textoPreparo,
    valor_particular: item.valor_particular,
    valor_convenio: item.valor_convenio,
    valor_aplicado: convenio ? item.valor_convenio : item.valor_particular,
    valor_a_confirmar: item.valor_particular == null,
  };
}

const RX_RE = /\b(rx|raio|raiox|radiografia|radiografias)\b/;

/** Busca só em Raio-X e complementares (algoritmo de sempre). */
function buscarImagem(termo, limite = 6) {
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
    return { ...x, hits, cobertura: hits / q.length, score };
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

// ───────────────────────── Laboratório ─────────────────────────
// Sinônimos e palavras genéricas portados da busca do "Sistema Carijos - TESTE" (equipe da clínica),
// com alguns acréscimos para o jeito que o paciente escreve no WhatsApp.

const GENERIC_LAB = new Set(['rx', 'raio', 'raiox', 'raio-x', 'x', 'de', 'da', 'do', 'dos', 'das', 'e', 'em', 'exame', 'exames',
  'com', 'sem', 'ap', 'pa', 'perfil', 'lateral', 'lat', 'obliqua', 'obliquas', 'incidencia', 'incidencias', 'simples',
  'dosagem', 'pesquisa', 'teste', 'o', 'a', 'total', 'completo', 'ou', 'para', 'no', 'na',
  // Acréscimos do WhatsApp
  'quero', 'fazer', 'valor', 'preco', 'quanto', 'custa', 'fica', 'orcamento', 'particular', 'convenio', 'um', 'uma',
  'pra', 'os', 'as', 'nos', 'nas', 'ao', 'pelo', 'pela', 'meu', 'minha', 'laboratorio', 'laboratorial', 'coleta', 'nivel', 'taxa', '-', '/', '+']);

const SYN_LAB = {
  tgo: ['tgo', 'ast/'], ast: ['ast/', 'tgo'], tgp: ['tgp', 'alt/'], alt: ['alt/', 'tgp'], eas: ['urina rotina'], epf: ['parasitolog'], ppf: ['parasitolog'],
  fezes: ['fezes', 'parasitolog', 'fecal', 'coprocultura', 'sangue oculto', 'calprotectina', 'clostridium'],
  urina: ['urina', 'urinari', 'urocultura', 'u24', '24h', 'microalbumin', 'proteinuria', 'clearance'],
  glicose: ['glicose', 'glicemia'], glicemia: ['glicemia', 'glicose'], acucar: ['glicemia', 'glicose', 'glicada'], diabetes: ['glicemia', 'glicada', 'glicose', 'insulina', 'homa'],
  colesterol: ['colesterol', 'lipidograma'], gordura: ['colesterol', 'triglic', 'lipid'], triglicerides: ['triglic'], triglicerideos: ['triglic'],
  tireoide: ['tsh', 't4 ', 't3 ', 'tireo', 'trab'], tiroide: ['tsh', 't4 ', 't3 ', 'tireo'], gravidez: ['hcg', 'sexagem'], beta: ['hcg', 'beta'],
  sifilis: ['vdrl', 'treponema'], vit: ['vitamina'], figado: ['tgo', 'tgp', 'gama', 'bilirrub', 'fosfatase', 'albumina'], rim: ['creatinina', 'ureia', 'clearance'], rins: ['creatinina', 'ureia', 'clearance'],
  pcr: ['proteina c reativa', 'proteina c ultra', 'pcr'], vhs: ['hemossedimentacao', 'vhs'], hb: ['hemoglobina'], ecg: ['eletrocardiograma'], eeg: ['eletroencefalograma'], espiro: ['espirometria'],
  pulmao: ['espirometria', 'funcao pulmonar', 'torax'], coracao: ['coracao', 'eletrocardiograma', 'cpk', 'troponina', 'probnp'], prostata: ['psa'], hepatite: ['hepatite', 'hbs', 'hcv', 'hav', 'hbe', 'hbc'],
  vitd: ['hidroxivitamina d'], b12: ['b12'], ferro: ['ferro', 'ferritina', 'transferrina'], anemia: ['hemograma', 'ferro', 'ferritina', 'b12', 'folico', 'reticulocito'],
  hiv: ['hiv'], dengue: ['dengue'], covid: ['covid', 'coronavirus', 'sars'], alergia: ['ige'],
  testosterona: ['testosterona'], hormonio: ['hormon', 'tsh', 'lh', 'fsh', 'folic', 'estradiol', 'progesterona', 'prolactina', 'testosterona'], fsh: ['foliculo estimulante'], lh: ['luteinizante'],
  coagulograma: ['coagulograma', 'protrombina', 'ttpa', 'tromboplastina'], tap: ['protrombina'], inr: ['protrombina'], rni: ['protrombina'], ttpa: ['tromboplastina'],
  sangue: ['laboratorio - sangue'], plaquetas: ['plaquetas'],
  // Acréscimos do WhatsApp
  papanicolau: ['citologia oncotica'], preventivo: ['citologia oncotica'], lipidico: ['lipidograma'], lipidograma: ['lipidograma'],
  ureia: ['ureia'], hemoglobina: ['hemoglobina'], glicada: ['glicada'], ck: ['cpk'], tipagem: ['grupo sanguineo'],
};
// Sinônimos que valem como "o mesmo exame" (os demais são categorias: tireoide, fígado, fezes, urina...).
const CATEGORIA_LAB = new Set(['fezes', 'urina', 'acucar', 'diabetes', 'colesterol', 'gordura', 'tireoide', 'tiroide', 'gravidez',
  'sifilis', 'figado', 'rim', 'rins', 'pulmao', 'coracao', 'prostata', 'hepatite', 'ferro', 'anemia', 'alergia', 'hormonio',
  'coagulograma', 'sangue', 'covid', 'dengue', 'beta', 'vit']);
// Material da coleta: ajuda a filtrar ("chumbo na urina"), mas sozinho não escolhe exame ("exame de sangue").
const MATERIAL_LAB = new Set(['sangue', 'urina', 'fezes']);
// Palavras do nome que não diferenciam o exame ("FERRITINA SÉRICA" = ferritina).
const NEUTRO_LAB = new Set(['serico', 'serica', 'plasmatico', 'plasmatica', 'sanguineo']);
// Pedido que é um grupo de exames com preços diferentes: sempre perguntar qual está no pedido.
const OPCOES_LAB = {
  colesterol: ['COL', 'CTF', 'HDL', 'LDL', 'LID'],
};
// Palavra sozinha que, no WhatsApp, quase sempre quer dizer um exame específico.
const PREFERIDO_LAB = {
  urina: 'EAS', 'urina rotina': 'EAS', fezes: 'EPF', 'parasitologico': 'EPF',
  glicose: 'GLI', glicemia: 'GLI', 'glicose jejum': 'GLI', 'glicemia jejum': 'GLI',
};

function normLab(s) {
  return String(s || '').normalize('NFD').replace(/[̀-ͯ]/g, '').toLowerCase().replace(/[‐-―]/g, '-')
    .replace(/([a-z])\.(?=[a-z](\.|\b))/g, '$1'); // "V.D.R.L." → "vdrl."
}
function tokensLab(q) {
  let s = ` ${normLab(q).replace(/[^a-z0-9/\-\s]/g, ' ').replace(/\s+/g, ' ').trim()} `;
  // Formas comuns do pedido/WhatsApp → nome da tabela.
  s = s.replace(/ urina tipo (1|i) /g, ' urina rotina ').replace(/^ urina (1|i) $/, ' urina rotina ').replace(/ sumario de urina /g, ' urina rotina ')
    .replace(/ perfil lipidico /g, ' lipidograma ').replace(/ hemoglobina glicosilada /g, ' hemoglobina glicada ')
    .replace(/ (vitamina|vit) d3? /g, ' vitamina d vitd ').replace(/ beta ?hcg /g, ' beta hcg ')
    .replace(/ gama ?gt /g, ' gama gt ').replace(/ t4l /g, ' t4 livre ').replace(/ t3l /g, ' t3 livre ')
    .replace(/ tipagem sanguinea /g, ' tipagem ');
  // Plural → singular ("bilirrubinas" acha "BILIRRUBINA..."; a busca é por trecho do nome).
  return s.split(/\s+/).filter(Boolean)
    .map(t => (t.length > 4 && t.endsWith('s') && !SYN_LAB[t] && !GENERIC_LAB.has(t) ? t.slice(0, -1) : t));
}
const palavrasNome = (nome) => normLab(nome).split(/[^a-z0-9]+/).filter(Boolean);

const INDEX_LAB = TABELA.itens.filter(ehLaboratorio).map(item => ({
  item,
  nk: normLab(item.exame),
  k: `${normLab(`${item.exame} laboratorio - ${item.regiao} ${item.codigo_lab || ''}`)} laboratorio`,
  cod: normLab(item.codigo_lab || ''),
  palavras: palavrasNome(item.exame).filter(p => !GENERIC_LAB.has(p) && !NEUTRO_LAB.has(p)),
}));
const ORDEM_REGIAO = ['Sangue e outros', 'Urina', 'Fezes'];
const porCodigoLab = (cod) => INDEX_LAB.find(x => x.item.codigo_lab === cod);
const chavePreco = (item) => `${item.exame}|${item.regiao}|${JSON.stringify(item.precos)}|${item.preparo}`;

/**
 * Busca no laboratório. Devolve [] ou uma lista com a decisão:
 *   'unico'     → o primeiro é o exame (os demais, se houver, são o mesmo exame com o mesmo preço);
 *   'ambiguo'   → variações próximas com preço/preparo diferentes: perguntar qual está no pedido;
 *   'categoria' → pedido genérico ("exame de sangue", "tireoide"): perguntar quais exames.
 */
export function buscarLaboratorio(termo, limite = 6, semMaterial = false) {
  let ts = tokensLab(termo);
  // 2ª tentativa sem o material ("chumbo na urina" quando o chumbo da tabela é no sangue): a recepção confirma.
  if (semMaterial) ts = ts.filter(t => !MATERIAL_LAB.has(t));
  if (!ts.length) return [];
  const main = ts.filter(t => !GENERIC_LAB.has(t) && !(t.length === 1 && !/\d/.test(t)));
  if (!main.length) return [];
  const chave = main.filter(t => t !== 'vitd').join(' ');
  const res = (lista, decisao, extra = {}) => lista.slice(0, limite).map((x, i) => ({ item: x.item, score: 1 - i * 0.01, lab: true, decisao, ...extra }));

  if (OPCOES_LAB[chave]) return res(OPCOES_LAB[chave].map(porCodigoLab).filter(Boolean), 'ambiguo');
  if (PREFERIDO_LAB[chave]) { const p = porCodigoLab(PREFERIDO_LAB[chave]); if (p) return res([p], 'unico'); }

  const alts = (t) => (!SYN_LAB[t] ? [t] : CATEGORIA_LAB.has(t) ? [...new Set([t, ...SYN_LAB[t]])] : SYN_LAB[t]);
  const equiv = (t) => (CATEGORIA_LAB.has(t) ? [t] : [t, ...(SYN_LAB[t] || [])].map(a => a.replace(/\/$/, '').trim()));
  const hit = (x, t) => alts(t).some(a => x.k.includes(a)) || x.cod === t || (MATERIAL_LAB.has(t) && x.nk.includes(t));
  // "Forte": a palavra (ou um sinônimo exato) está no NOME do exame — não só no grupo ou na categoria.
  const forte = (x, t) => x.cod === t || equiv(t).some(a => x.nk.includes(a));
  // Palavra do nome coberta pelo pedido: igual, começa igual ("urinario"/"urina") ou parte de um sinônimo composto.
  const coberta = (p) => ts.some(t => (p.length < 3 || t.length < 3) ? p === t
    : equiv(t).some(a => p.startsWith(a) || (p.length >= 5 && a.startsWith(p)) || (a.includes(' ') && a.includes(p))));
  const mainForte = main.filter(t => !MATERIAL_LAB.has(t));

  const soLetras = (v) => normLab(v).replace(/[^a-z0-9]+/g, ' ').trim();
  const pedidoInteiro = soLetras(termo);
  const cands = [];
  for (const x of INDEX_LAB) {
    if (!main.every(t => hit(x, t))) continue;
    let sc = 0;
    for (const t of ts) if (hit(x, t)) sc += GENERIC_LAB.has(t) ? 1 : 3;
    if (x.nk.startsWith(alts(main[0])[0])) sc += 2;
    cands.push({
      ...x, sc,
      exato: soLetras(x.item.exame) === pedidoInteiro,
      codigo: main.length === 1 && x.cod === main[0],
      forte: mainForte.length > 0 && mainForte.every(t => forte(x, t)),
      sobra: x.palavras.filter(p => !coberta(p)).length,
    });
  }
  if (!cands.length) {
    return !semMaterial && main.some(t => MATERIAL_LAB.has(t)) && main.some(t => !MATERIAL_LAB.has(t))
      ? buscarLaboratorio(termo, limite, true) : [];
  }
  const ordem = (a, b) => (b.exato - a.exato) || (b.codigo - a.codigo) || (b.forte - a.forte) || (a.sobra - b.sobra) || (b.sc - a.sc)
    || (ORDEM_REGIAO.indexOf(a.item.regiao) - ORDEM_REGIAO.indexOf(b.item.regiao)) || a.nk.localeCompare(b.nk);
  cands.sort(ordem);
  const unicos = (lista) => [...new Map(lista.map(c => [chavePreco(c.item), c])).values()];
  // Nome igual ao pedido (ex: veio do pedido médico ou de uma resposta anterior): é ele.
  const exatos = unicos(cands.filter(c => c.exato));
  if (exatos.length) return res(exatos, exatos.length === 1 ? 'unico' : 'ambiguo');
  const fortes = cands.filter(c => c.forte || c.codigo);
  if (!fortes.length) return res(cands, 'categoria', { total_opcoes: cands.length });
  const [m] = fortes;
  // Nome do melhor com muitas palavras a mais que o pedido (ex: "covid", "hiv"): pedido vago, perguntar qual.
  if (!m.codigo && m.sobra >= 2 && unicos(fortes).length > 1) return res(unicos(fortes), 'ambiguo');
  const distintos = unicos(fortes.filter(c => c.codigo === m.codigo && c.sobra === m.sobra && c.sc === m.sc));
  return distintos.length === 1 ? res([m], 'unico') : res(distintos, 'ambiguo');
}

/**
 * Procura na tabela o(s) item(ns) que correspondem ao que o paciente pediu.
 * Retorna os candidatos ordenados (o primeiro é o mais provável). Código TUSS bate direto.
 * Raio-X/complementares têm preferência quando o pedido bate por inteiro com um deles
 * ou fala em raio-X; senão, procura no laboratório.
 */
export function buscarExame(termo, limite = 6) {
  const codigo = String(termo || '').match(/\b(\d{8})\b/);
  if (codigo) {
    const porCodigo = INDEX.filter(x => x.item.codigo_tuss === codigo[1]);
    if (porCodigo.length) return porCodigo.slice(0, limite).map(x => ({ ...x, score: 1 }));
  }
  const img = buscarImagem(termo, limite);
  if (RX_RE.test(norm(termo))) return img;
  if (img.length && !img[0].parcial && img[0].cobertura === 1) return img;
  const lab = buscarLaboratorio(termo, limite);
  return lab.length ? lab : img;
}

/** Exames que a clínica NÃO faz por esta tabela — o agente orienta ligar. */
const FORA_DA_TABELA = /ultrass|ultra som|usg|doppler|tomograf|\btc\b|ressonanc|\brm\b|mamograf|densitometr|ecocardio|\beco\b|holter|\bmapa\b|endoscop|colonoscop|biopsia|ergometr|esforco|esteira|cintilograf|audiometr|tricoscop|patch/;

// "tgo e tgp", "hemograma, glicose e tsh": vários exames num item só.
const SEPARADORES = /\s*(?:,|;|\+|\be\b|\bmais\b)\s*/i;

/** Resolve um pedido: item, ambíguo, não encontrado ou fora da tabela. Pode virar vários (lista). */
function resolverPedido(termo, convenio, profundidade = 0) {
  if (FORA_DA_TABELA.test(norm(termo))) return [{ fora: termo }];
  const achados = buscarExame(termo);
  // Resolvido = laboratório com decisão, ou Raio-X/complementar que cobre o pedido inteiro (ou código TUSS).
  const a0 = achados[0];
  const resolvido = a0 && !a0.parcial && (a0.lab ? a0.decisao !== 'categoria' : (a0.cobertura === undefined || a0.cobertura === 1));
  if (!resolvido && profundidade === 0) {
    const partes = termo.split(SEPARADORES).map(p => p.trim()).filter(p => p && !/^(exames?|de|do|da)$/i.test(p));
    if (partes.length > 1) {
      const sub = partes.map(p => resolverPedido(p, convenio, 1));
      // Só divide se cada parte achou alguma coisa na tabela (senão era um nome só, ex: "Tórax PA e perfil").
      if (sub.every(r => r.some(x => x.item || x.ambiguo))) return sub.flat();
    }
  }
  if (!achados.length) return [{ naoEncontrado: termo }];
  const opcoes = () => achados.map(a => formatItem(a.item, { convenio }));
  if (achados[0].parcial) {
    // Nunca vira item com preço certo: o detalhe pedido não está na tabela, a recepção confirma.
    return [{ ambiguo: {
      pedido: termo,
      detalhe_nao_consta: achados[0].faltou,
      obs: `A tabela tem este exame, mas não com "${achados[0].faltou}": diga ao paciente as opções da tabela com os valores e que esse detalhe do pedido a recepção confirma pelo (31) 3222-1000.`,
      opcoes: opcoes(),
    } }];
  }
  if (achados[0].decisao === 'categoria') {
    const muitas = achados[0].total_opcoes > 12;
    return [{ ambiguo: {
      pedido: termo,
      generico: true,
      obs: `Pedido genérico (${achados[0].total_opcoes} exames de laboratório combinam): pergunte quais exames estão escritos no pedido médico ou peça uma foto do pedido.${muitas ? '' : ' Pode citar as opções abaixo.'}`,
      opcoes: muitas ? [] : opcoes(),
    } }];
  }
  if (achados[0].decisao === 'unico') return [{ item: { pedido: termo, ...formatItem(achados[0].item, { convenio }) } }];
  if (achados[0].decisao === 'ambiguo') return [{ ambiguo: { pedido: termo, opcoes: opcoes() } }];
  const precos = new Set(achados.map(a => `${a.item.valor_convenio}|${a.item.valor_particular}|${a.item.preparo}`));
  if (achados.length === 1 || precos.size === 1) return [{ item: { pedido: termo, ...formatItem(achados[0].item, { convenio }) } }];
  return [{ ambiguo: { pedido: termo, opcoes: opcoes() } }];
}

/** Linhas de preço (Dinheiro/PIX + 4 formas) dos itens já formatados. */
export function linhasDePreco(itens) {
  return itens.map(i => ({
    valor: i.valor_aplicado ?? null,
    precos: i.valores_por_forma ? FORMAS_TABELA.map(f => i.valores_por_forma[f]) : undefined,
  }));
}

/**
 * Orçamento de uma lista de exames (texto livre ou nomes do pedido médico).
 * convenio: true se o paciente vai usar convênio (valor da coluna "Convênio" de Raio-X/complementares);
 * laboratório é sempre pela tabela particular.
 */
export function orcarExames(pedidos, { convenio = false } = {}) {
  const itens = [];
  const ambiguos = [];
  const naoEncontrados = [];
  const foraDaTabela = [];
  const termos = pedidos.map(p => String(p || '').trim()).filter(Boolean);
  for (const termo of termos) {
    for (const r of resolverPedido(termo, convenio)) {
      if (r.item) itens.push(r.item);
      else if (r.ambiguo) ambiguos.push(r.ambiguo);
      else if (r.naoEncontrado) naoEncontrados.push(r.naoEncontrado);
      else if (r.fora) foraDaTabela.push(r.fora);
    }
  }
  const temLab = itens.some(i => i.tipo === 'Laboratório');
  const totais = totaisPorForma(linhasDePreco(itens));
  const todos = [...itens, ...ambiguos.flatMap(a => a.opcoes)];
  const grupos = new Set(todos.map(i => i.tipo));
  const codigosPreparo = [...new Set(todos.map(i => codigoPreparo(i.preparo)).filter(Boolean))];
  const desconto = itens.length ? {
    maximo_pct: totais.desconto_max_pct,
    texto: totais.desconto_max_pct > 0
      ? `${textoDesconto(totais.total)} (sobre o total em dinheiro/PIX; vale em qualquer forma de pagamento e é aplicado na recepção).`
      : 'Pela regra da clínica, este orçamento não tem desconto (o desconto começa em orçamentos acima de R$ 100,00 em dinheiro/PIX).',
  } : undefined;
  let obsPreparoLab;
  if (codigosPreparo.includes('J8') && codigosPreparo.some(c => ['J4', 'MED', 'PSA', 'HOR'].includes(c))) {
    obsPreparoLab = 'Os exames de sangue são coletados juntos: vale o jejum maior (8 horas).';
  }
  return {
    pagamento: convenio ? 'convênio (valor da coluna Convênio da tabela)' : 'particular',
    itens,
    total: itens.length ? totais.total : undefined,
    total_tem_item_a_confirmar: itens.some(i => i.valor_a_confirmar) || undefined,
    // Laboratório muda de valor conforme a forma de pagamento; imagem/complementares não.
    formas_pagamento: !itens.length ? undefined
      : temLab ? totais.formas
        : 'mesmo valor em qualquer forma de pagamento (dinheiro, PIX, débito ou crédito)',
    desconto,
    laboratorio_convenio: temLab && convenio
      ? 'Laboratório é sempre pela tabela particular (valores acima); a cobertura do convênio para os exames de laboratório é confirmada na recepção.'
      : undefined,
    ambiguos: ambiguos.length ? ambiguos : undefined,
    nao_encontrados: naoEncontrados.length ? naoEncontrados : undefined,
    fora_da_tabela: foraDaTabela.length ? foraDaTabela : undefined,
    // Com vários pedidos o agente (sobretudo por voz) resumia e pulava algum; a lista explícita
    // lembra de responder cada um, inclusive os ambíguos e os que não estão na tabela.
    responda_todos: termos.length > 1 ? `Responda sobre os ${termos.length} pedidos, sem pular nenhum: ${termos.join('; ')}.` : undefined,
    preparos: codigosPreparo.map(c => {
      const { titulo, orientacoes } = TABELA.preparos[c];
      return { codigo: c, titulo, orientacoes };
    }),
    obs_preparo_laboratorio: obsPreparoLab,
    sem_preparo_obs: [...grupos].some(g => g !== 'Laboratório') ? TABELA.sem_preparo : undefined,
    atendimento: [...grupos].map(g => {
      const { texto_catalogo, ...a } = TABELA.atendimento[g] || {};
      return { tipo: g, ...a };
    }),
    levar_no_dia: TABELA.levar_no_dia,
    // Só laboratório: as orientações de Raio-X (metal, gravidez, código P) não se aplicam.
    orientacoes_chegada: [...grupos].some(g => g !== 'Laboratório') ? TABELA.orientacoes_chegada
      : TABELA.orientacoes_chegada.filter(o => !/metal|raio-x|c[óo]digo p/i.test(o)),
    regra_pedido_medico: TABELA.regra_pedido_medico,
  };
}
