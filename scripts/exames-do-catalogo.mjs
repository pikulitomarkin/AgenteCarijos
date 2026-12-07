#!/usr/bin/env node
/**
 * Regenera data/exames_carijos.json a partir do catálogo da aba Gestão do site
 * (api/_lib/gestao/catalogo.json — 108 Raio-X, 7 complementares e 449 de laboratório).
 *
 *   node scripts/exames-do-catalogo.mjs                          → usa ../api/_lib/gestao/catalogo.json
 *   node scripts/exames-do-catalogo.mjs --catalogo /caminho.json → outro catálogo
 *   node scripts/exames-do-catalogo.mjs --conferir               → só confere (não grava)
 *
 * O worker é publicado sozinho no VPS (sem a pasta api/ do site): por isso os dados são
 * copiados para o JSON do worker em vez de importados em tempo de execução.
 *
 * Mantém:
 *   - os campos de topo do JSON atual (endereço, telefones, atendimento, preparos P1–P4 etc.);
 *   - o formato dos itens de Raio-X/complementares e a ordem em que já estavam, com valores,
 *     código e preparo vindos do catálogo (a linha duplicada "Coluna toracolombar" 100/120 sai:
 *     vale só a do catálogo, 120/140).
 * Acrescenta:
 *   - os itens de laboratório: { grupo:'Laboratório', regiao:'Sangue e outros'|'Urina'|'Fezes',
 *     codigo_tuss:null, codigo_lab, exame, preparo (código), precos:{dinheiro,debito,credito1x,credito2x}, ver:null };
 *   - os preparos do laboratório (J4, J8, CUR, URI, U24, FEZ, HOR, MED, PSA, ESP, GIN, LAB);
 *   - o horário do laboratório em atendimento['Laboratório'];
 *   - formas_pagamento, regra_pagamento e regra_desconto.
 */
import { readFileSync, writeFileSync } from 'fs';
import { fileURLToPath } from 'url';

const argv = process.argv.slice(2);
const opt = (k) => { const i = argv.indexOf(k); return i >= 0 ? argv[i + 1] : null; };
const CONFERIR = argv.includes('--conferir');

const RAIZ = new URL('../', import.meta.url);
const CAMINHO_CATALOGO = opt('--catalogo') || fileURLToPath(new URL('../api/_lib/gestao/catalogo.json', RAIZ));
const CAMINHO_SAIDA = fileURLToPath(new URL('data/exames_carijos.json', RAIZ));

const catalogo = JSON.parse(readFileSync(CAMINHO_CATALOGO, 'utf8'));
const atual = JSON.parse(readFileSync(CAMINHO_SAIDA, 'utf8'));

const erro = (msg) => { console.error(`ERRO: ${msg}`); process.exit(1); };

// ---------- Raio-X e complementares ----------
// Grupo do catálogo → região usada no JSON do worker (mesma grafia de antes).
const REGIAO_RX = {
  'Crânio e face': 'Crânio e Face',
  'Coluna vertebral': 'Coluna Vertebral',
  'Tórax': 'Tórax',
  'Abdome, bacia e quadril': 'Abdome, Bacia e Quadril',
  'Membros superiores': 'Membros Superiores',
  'Membros inferiores': 'Membros Inferiores',
};

const catImg = catalogo.itens.filter(i => i.tipo === 'rx' || i.tipo === 'cp');
const porNome = new Map();
for (const i of catImg) {
  if (porNome.has(i.nome)) erro(`exame de imagem repetido no catálogo: ${i.nome}`);
  porNome.set(i.nome, i);
}

function itemImagem(cat, modelo) {
  const ver = modelo?.ver ?? (cat.nome.match(/\(ver ([^)]+)\)/)?.[1] || null);
  return {
    grupo: cat.tipo === 'cp' ? 'Exames complementares' : 'Raio-X',
    regiao: cat.tipo === 'cp' ? null : (REGIAO_RX[cat.grupo] ?? modelo?.regiao ?? cat.grupo),
    codigo_tuss: cat.codigo ?? null,
    exame: cat.nome,
    preparo: cat.preparo ?? null,
    valor_convenio: cat.valor_convenio ?? null,
    valor_particular: cat.valor_particular ?? null,
    ver,
  };
}

const usados = new Set();
const itensImagem = [];
const removidos = [];
// Ordem antiga primeiro (o agente e os testes estão acostumados com ela).
for (const antigo of atual.itens.filter(i => i.grupo !== 'Laboratório')) {
  const cat = porNome.get(antigo.exame);
  if (!cat) { removidos.push(`${antigo.exame} (não está no catálogo)`); continue; }
  if (usados.has(antigo.exame)) {
    removidos.push(`${antigo.exame} ${antigo.valor_convenio}/${antigo.valor_particular} (duplicata; vale ${cat.valor_convenio}/${cat.valor_particular})`);
    continue;
  }
  usados.add(antigo.exame);
  itensImagem.push(itemImagem(cat, antigo));
}
const novosImagem = catImg.filter(c => !usados.has(c.nome));
for (const cat of novosImagem) itensImagem.push(itemImagem(cat, null));

// ---------- Laboratório ----------
const REGIAO_LAB = {
  'Laboratório – Sangue e outros': 'Sangue e outros',
  'Laboratório – Urina': 'Urina',
  'Laboratório – Fezes': 'Fezes',
};
const catLab = catalogo.itens.filter(i => i.tipo === 'lab');
const itensLab = catLab.map(cat => {
  const regiao = REGIAO_LAB[cat.grupo];
  if (!regiao) erro(`grupo de laboratório desconhecido: ${cat.grupo} (${cat.nome})`);
  if (!Array.isArray(cat.precos_lab) || cat.precos_lab.length !== 4) erro(`precos_lab inválido em ${cat.nome}`);
  const [dinheiro, debito, credito1x, credito2x] = cat.precos_lab.map(v => (v == null ? null : Number(v)));
  return {
    grupo: 'Laboratório',
    regiao,
    codigo_tuss: null,
    codigo_lab: cat.codigo ?? null,
    exame: cat.nome,
    preparo: cat.preparo ?? null,
    precos: { dinheiro, debito, credito1x, credito2x },
    ver: null,
  };
});

// Preparos do laboratório (os de imagem P1–P4 continuam com o texto detalhado do JSON atual).
const codigosLab = [...new Set(catLab.map(i => i.preparo).filter(Boolean))];
const preparos = { ...atual.preparos };
for (const cod of Object.keys(catalogo.preparos)) {
  const p = catalogo.preparos[cod];
  if (/^P\d$/.test(cod)) {
    if (!preparos[cod]) preparos[cod] = { titulo: p.titulo, exames: p.titulo, orientacoes: p.instrucoes, cor: p.cor };
    else preparos[cod] = { ...preparos[cod], cor: p.cor };
    continue;
  }
  preparos[cod] = { titulo: p.titulo, exames: 'Laboratório', orientacoes: p.instrucoes, cor: p.cor };
}
for (const cod of codigosLab) if (!preparos[cod]) erro(`preparo ${cod} usado no laboratório não existe no catálogo`);
for (const i of itensImagem) if (i.preparo && !preparos[i.preparo]) erro(`preparo ${i.preparo} de ${i.exame} não existe`);

// Horário do laboratório: o texto do catálogo é a fonte; a forma curta abaixo precisa bater com ele.
const horLab = catalogo.horarios?.lab || '';
if (!/sem agendamento/i.test(horLab) || !/segunda a s[áa]bado/i.test(horLab) || !/7h [àa]s 10h/i.test(horLab)) {
  erro(`o horário do laboratório mudou no catálogo ("${horLab}"): atualize atendimento['Laboratório'] neste script.`);
}
const atendimento = {
  ...atual.atendimento,
  'Laboratório': {
    forma: 'Coleta sem agendamento – por ordem de chegada',
    horario: 'Segunda a sábado, 7h às 10h',
    texto_catalogo: horLab,
    atencao: 'Sempre pela tabela particular. Convênio no laboratório: a cobertura é confirmada na recepção.',
  },
};

// ---------- Regra de desconto ----------
const faixas = (catalogo.regra_desconto?.faixas || []).map(f => ({ acima_de: Number(f.acima_de), ate_pct: Number(f.ate_pct) }))
  .sort((a, b) => b.acima_de - a.acima_de);
const ESPERADO = [[500, 20], [200, 15], [150, 10], [100, 5]];
if (faixas.length !== ESPERADO.length || faixas.some((f, k) => f.acima_de !== ESPERADO[k][0] || f.ate_pct !== ESPERADO[k][1])) {
  erro(`as faixas de desconto mudaram no catálogo (${JSON.stringify(faixas)}): atualize services/precosExames.js e este script.`);
}

const { itens: _itensAntigos, ...topoAtual } = atual;
const saida = {
  ...topoAtual,
  fonte_catalogo: catalogo.fonte,
  atendimento,
  preparos,
  formas_pagamento: catalogo.formas_tabela,
  regra_pagamento: 'Raio-X, eletrocardiograma, eletroencefalograma, espirometria e prova de função pulmonar: mesmo valor em qualquer forma de pagamento (tabela Particular ou Convênio). Laboratório: valor de cada forma de pagamento (Dinheiro/PIX, Débito, Crédito 1x, Crédito 2x), sempre pela tabela particular; convênio no laboratório tem a cobertura confirmada na recepção.',
  regra_desconto: {
    faixas,
    base: 'Total do orçamento em Dinheiro/PIX (laboratório) + tabela escolhida (imagem/complementares).',
    observacao: 'Vale para todas as formas de pagamento e é aplicado na recepção. Mais que o máximo só com autorização da administração.',
  },
  observacoes_laboratorio: 'Itens de laboratório: codigo_lab é o código interno do laboratório; precos traz o valor em cada forma de pagamento; preparo é o código em preparos.',
  itens: [...itensImagem, ...itensLab],
};

// ---------- Conferência ----------
const contar = (g) => saida.itens.filter(i => i.grupo === g).length;
const resumo = {
  'Raio-X': contar('Raio-X'),
  'Exames complementares': contar('Exames complementares'),
  'Laboratório': contar('Laboratório'),
  total: saida.itens.length,
};
const esperado = { rx: catalogo.itens.filter(i => i.tipo === 'rx').length, cp: catalogo.itens.filter(i => i.tipo === 'cp').length, lab: catLab.length };
if (resumo['Raio-X'] !== esperado.rx || resumo['Exames complementares'] !== esperado.cp || resumo['Laboratório'] !== esperado.lab) {
  erro(`contagem não bate com o catálogo: ${JSON.stringify(resumo)} x ${JSON.stringify(esperado)}`);
}
const toracolombar = saida.itens.filter(i => /^Coluna toracolombar/.test(i.exame));
if (toracolombar.length !== 1 || toracolombar[0].valor_convenio !== 120 || toracolombar[0].valor_particular !== 140) {
  erro(`Coluna toracolombar deveria ser uma linha só, 120/140: ${JSON.stringify(toracolombar)}`);
}

console.log(`Catálogo: ${CAMINHO_CATALOGO}`);
console.log(`Itens: ${JSON.stringify(resumo)}`);
console.log(`Preparos: ${Object.keys(preparos).join(', ')}`);
if (removidos.length) console.log(`Saíram: ${removidos.join('; ')}`);
if (novosImagem.length) console.log(`Novos de imagem: ${novosImagem.map(i => i.nome).join('; ')}`);

const texto = `${JSON.stringify(saida, null, 1)}\n`;
if (CONFERIR) {
  const igual = readFileSync(CAMINHO_SAIDA, 'utf8') === texto;
  console.log(igual ? 'data/exames_carijos.json está em dia com o catálogo.' : 'data/exames_carijos.json está DESATUALIZADO: rode sem --conferir.');
  process.exit(igual ? 0 : 1);
}
writeFileSync(CAMINHO_SAIDA, texto);
console.log(`Gravado: ${CAMINHO_SAIDA}`);
