#!/usr/bin/env node
// Importador do cronograma do CRM (v6) para crm_campanhas / crm_contatos / crm_disparos.
//
//   node scripts/crm-importar.mjs --dry-run [csv]              (padrão; não toca no banco)
//   node scripts/crm-importar.mjs --dry-run --medicos          (idem + confere doctor_id lendo doctors; só leitura)
//   node scripts/crm-importar.mjs --dry-run --saida /caminho/fora/do/repo/dezembro.json
//   node scripts/crm-importar.mjs --gravar [csv]               (precisa SUPABASE_URL e SUPABASE_SERVICE_KEY)
//   node scripts/crm-importar.mjs --gravar --de-json /caminho/dezembro.json   (usa o resultado do dry-run, sem ler o CSV)
//
// Opções: --csv arq.csv | --premissas arq.xlsx (planilha v4: abas Premissas p/ chance e ticket)
//         --campanha "Dezembro 2026 v6"
//         --medicos (no dry-run: lê doctors do banco, só leitura, e confere o doctor_id de cada profissional)
//         --medicos-json arq.json (no dry-run: o mesmo, com uma lista [{id, full_name, active, deleted_at}])
// LGPD: o CSV traz dados reais de pacientes. Nada é copiado para o repositório e os logs só
// mostram contagens ou exemplos mascarados.
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const AQUI = path.dirname(fileURLToPath(import.meta.url));
const HOME = os.homedir();
const CSV_PADRAO = path.join(HOME, 'Downloads', 'Cronograma_WhatsApp_Dezembro_v6_prioridade.csv');
const NOME_CAMPANHA = 'Dezembro 2026 v6';
const ANO = 2026;

// ---------- argumentos ----------
const argv = process.argv.slice(2);
const opt = (n) => { const i = argv.indexOf(n); return i >= 0 ? argv[i + 1] : null; };
const GRAVAR = argv.includes('--gravar');
const arqCsv = opt('--csv') || argv.find((a) => a.toLowerCase().endsWith('.csv')) || CSV_PADRAO;
const arqSaida = opt('--saida');
const arqDeJson = opt('--de-json');
const nomeCampanha = opt('--campanha') || NOME_CAMPANHA;

const EH_PRINCIPAL = !!process.argv[1] && path.resolve(process.argv[1]) === fileURLToPath(import.meta.url);

// ---------- utilidades ----------
const semAcento = (s) => String(s || '').normalize('NFD').replace(/[̀-ͯ]/g, '').toLowerCase().replace(/\s+/g, ' ').trim();
const mascNome = (n) => (n ? `${String(n).slice(0, 3)}***` : '***');
const mascTel = (t) => { const s = String(t || ''); return s.length > 8 ? `${s.slice(0, 4)}*****${s.slice(-4)}` : '***'; };
const escRe = (s) => s.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
const mediana = (a) => { if (!a.length) return null; const s = [...a].sort((x, y) => x - y); const m = s.length >> 1; return s.length % 2 ? s[m] : (s[m - 1] + s[m]) / 2; };
const iso = (d, m, a = ANO) => `${a}-${String(m).padStart(2, '0')}-${String(d).padStart(2, '0')}`;

function achar(glob) {
  const dir = path.join(HOME, 'Downloads');
  try {
    const f = fs.readdirSync(dir).find((n) => /^CRM_Dezembro_v4_Carijos.*IA\.xlsx$/i.test(n.normalize('NFC')));
    return f ? path.join(dir, f) : null;
  } catch { return null; }
}

// ---------- templates → expressões regulares ----------
const DIA = String.raw`n[ao]s? (?:segunda|terça|quarta|quinta|sexta|sábado|domingo)(?:-feira)? \(\d{2}\/\d{2}\)(?: pela manhã| à tarde)?`;
const DIAS = String.raw`${DIA}(?:(?:, | e )${DIA})*`;
const RODAPE_A = / Se não quiser mais receber nossas mensagens, responda SAIR\.$/;
const RODAPE_B = / Para não receber mais mensagens, responda SAIR\.$/;

function montarTemplates() {
  const lista = JSON.parse(fs.readFileSync(path.join(AQUI, '..', 'data', 'crm_templates.json'), 'utf8'));
  return lista
    .filter((t) => !['crm_oferta_followup', 'crm_reagendar_falta', 'crm_retomar_atendimento'].includes(t.name))
    .map((t) => {
      const corpo = t.components.find((c) => c.type === 'BODY').text;
      const diasVar = new Set([...corpo.matchAll(/\{\{\d+\}\} \{\{(\d+)\}\}/g)].map((m) => m[1]));
      const vistos = new Set();
      let re = '';
      let resto = corpo;
      while (resto.length) {
        const m = resto.match(/\{\{(\d+)\}\}/);
        if (!m) { re += escRe(resto); break; }
        re += escRe(resto.slice(0, m.index));
        const n = m[1];
        if (vistos.has(n)) re += `\\k<v${n}>`;
        else re += `(?<v${n}>${diasVar.has(n) ? DIAS : n === '1' ? '[^!,]+?' : '.+?'})`;
        vistos.add(n);
        resto = resto.slice(m.index + m[0].length);
      }
      const nVars = new Set([...corpo.matchAll(/\{\{(\d+)\}\}/g)].map((m) => m[1])).size;
      return { nome: t.name, categoria: t.category, corpo, nVars, diasVar: [...diasVar][0] || null, re: new RegExp(`^${re}$`, 'u'), variante: t.name.startsWith('crm_curto') ? 'B' : 'A' };
    });
}

function casar(tpls, msg) {
  const limpa = msg.replace(RODAPE_A, '').replace(RODAPE_B, '').trim();
  const achados = [];
  for (const t of tpls) {
    const m = limpa.match(t.re);
    if (m) achados.push({ t, vars: Array.from({ length: t.nVars }, (_, i) => m.groups[`v${i + 1}`]) });
  }
  return achados;
}

const render = (corpo, vars) => corpo.replace(/\{\{(\d+)\}\}/g, (_, n) => vars[n - 1] ?? '');

// ---------- extração de dados da oferta ----------
function semanaDe(dias) {
  const m = dias && dias.match(/\((\d{2})\/(\d{2})\)/);
  if (!m) return [null, null];
  const d = new Date(Date.UTC(ANO, Number(m[2]) - 1, Number(m[1])));
  const dow = d.getUTCDay(); // 0 dom
  const seg = new Date(d); seg.setUTCDate(d.getUTCDate() - ((dow + 6) % 7));
  const sab = new Date(seg); sab.setUTCDate(seg.getUTCDate() + 5);
  return [seg.toISOString().slice(0, 10), sab.toISOString().slice(0, 10)];
}

function profissionalDe(v3) {
  if (!v3) return null;
  const dr = v3.match(/(?:^|\s)(Dra?\. .+)$/);
  if (dr) return dr[1].trim();
  const art = v3.match(/^(?:o|a) \S+ (.+)$/);
  return (art ? art[1] : v3).trim();
}

function extrair(tpl, vars, trilha) {
  const n = tpl.nome;
  let especialidade = null; let prof = null; let dias = null;
  const limpaEsp = (s) => s.replace(/^(?:ao|à|aos|às|o|a)\s+/i, '').trim();
  if (tpl.diasVar) dias = vars[Number(tpl.diasVar) - 1];
  const vProf = tpl.diasVar ? vars[Number(tpl.diasVar) - 2] : null;
  const ehCheckupHorario = /checkup_horario|reativacao_checkup/.test(n);
  if (vProf) prof = profissionalDe(vProf);
  if (/retorno_(chegando|vencido)/.test(n)) {
    especialidade = limpaEsp(vars[1]);
    const art = vProf && vProf.match(/^(?:o|a) (\S+(?: geral)?) (?:Dra?\.)/);
    if (art) especialidade = art[1];
  } else if (/vip|horarios|curto_consulta/.test(n)) especialidade = vars[1];
  else if (ehCheckupHorario) especialidade = 'Check-up';
  else if (/exame_anual/.test(n)) especialidade = /eletrocardiograma/i.test(vars[1]) ? 'Eletrocardiograma' : 'Laboratório';
  else if (/checkup_2a5|curto_checkup$/.test(n)) especialidade = 'Check-up';
  if (/curto_consulta/.test(n) === false && /^crm_curto_retorno/.test(n)) especialidade = limpaEsp(vars[1]);
  return { especialidade, profissional: prof, dias };
}

// ---------- premissas (chance / ticket) ----------
const CHANCE_PADRAO = { R1: 0.2, R2: 0.15, E1: 0.08, A1: 0.08, R3: 0.08, A2: 0.05, A3: 0.03, C1: 0.025, C2: 0.01, C1b: 0.01 };

async function lerPremissas(arq) {
  const r = { chance: { ...CHANCE_PADRAO }, ticket: new Map(), fonte: 'padrão embutido (planilha não encontrada)' };
  if (!arq || !fs.existsSync(arq)) return r;
  const ExcelJS = (await import('exceljs')).default;
  const wr = new ExcelJS.stream.xlsx.WorkbookReader(arq, { sharedStrings: 'cache', styles: 'cache', worksheets: 'emit', hyperlinks: 'ignore' });
  for await (const ws of wr) {
    let ehPremissas = false; let modo = null; let n = 0;
    const chance = {}; const ticket = new Map();
    for await (const row of ws) {
      n++;
      const a = String(row.getCell(1).value ?? '').trim();
      const b = row.getCell(2).value;
      if (n === 1) { ehPremissas = /^Premissas/i.test(a); if (!ehPremissas) break; continue; }
      if (a === 'Trilha') { modo = 'chance'; continue; }
      if (a === 'Profissional') { modo = 'ticket'; continue; }
      if (!a) { continue; }
      const num = typeof b === 'object' && b ? b.result : b;
      if (typeof num !== 'number') { if (/^Ticket/i.test(a)) modo = null; continue; }
      if (modo === 'chance') chance[a.split(' ')[0]] = num;
      else if (modo === 'ticket') ticket.set(a, num);
    }
    if (ehPremissas) {
      if (Object.keys(chance).length) r.chance = chance;
      r.ticket = ticket; r.fonte = path.basename(arq).replace(/[^\w.-]+/g, '_');
      break;
    }
  }
  return r;
}

// ---------- leitura do CSV ----------
function lerCsv(arq) {
  const txt = fs.readFileSync(arq, 'utf8').replace(/^﻿/, '');
  const linhas = txt.split(/\r?\n/).filter((l) => l.length);
  const cab = linhas.shift().split(';');
  return { cab, linhas: linhas.map((l) => l.split(';')) };
}

// ---------- transformação ----------
async function transformar() {
  const tpls = montarTemplates();
  const { cab, linhas } = lerCsv(arqCsv);
  const esperado = ['ID', 'Data de envio', 'Horário', 'Onda', 'Ordem no dia', 'Paciente', 'Primeiro nome', 'WhatsApp', 'Mensagem', 'Teste A/B', 'Trilha'];
  if (cab.length !== 11 || esperado.some((e, i) => semAcento(cab[i]) !== semAcento(e))) throw new Error(`Cabeçalho do CSV inesperado (${cab.length} colunas).`);
  const prem = await lerPremissas(opt('--premissas') || achar());

  const stats = { linhas: linhas.length, casadas: 0, naoCasadas: 0, ambiguas: 0, telInvalidos: 0, colunasErradas: 0, varianteDivergente: 0 };
  const porTrilha = {}; const porTemplate = {}; const porData = {}; const porOnda = {}; const porVariante = {};
  const falhas = {}; const disparos = []; const tel = new Map();
  const ticketsEsp = new Map(); // especialidade -> tickets de profissionais conhecidos
  const pend = [];

  for (const c of linhas) {
    if (c.length !== 11) { stats.colunasErradas++; continue; }
    const [id, data, hora, onda, ordem, paciente, primeiro, whats, msg, ab, trilhaTxt] = c;
    const trilha = trilhaTxt.trim().split(' ')[0];
    porTrilha[trilha] = porTrilha[trilha] || { linhas: 0, casadas: 0 };
    porTrilha[trilha].linhas++;
    const dig = whats.replace(/\D/g, '');
    const telefone = /^55[1-9]\d9\d{8}$/.test(dig) ? dig : null;
    if (!telefone) { stats.telInvalidos++; continue; }
    const achados = casar(tpls, msg);
    if (!achados.length) {
      stats.naoCasadas++;
      (falhas[trilha] = falhas[trilha] || []).push(msg.split(primeiro).join(mascNome(primeiro)) + `  [${id}, ${mascTel(telefone)}]`);
      continue;
    }
    if (achados.length > 1) stats.ambiguas++;
    const { t, vars } = achados[0];
    stats.casadas++; porTrilha[trilha].casadas++;
    porTemplate[t.nome] = (porTemplate[t.nome] || 0) + 1;
    const variante = /^B/i.test(ab.trim()) ? 'B' : 'A';
    if (variante !== t.variante) stats.varianteDivergente++;
    const [dd, mm, aa] = data.split('/');
    const agendado = iso(dd, mm, aa);
    const ex = extrair(t, vars, trilha);
    const [semIni, semFim] = semanaDe(ex.dias);
    const vars2 = vars.map((v, i) => v);
    // Variável {{1}} deve ser o primeiro nome do CSV (mantém a grafia da planilha).
    const p = { id_externo: id, trilha, ordem: Number(ordem), agendado_para: agendado, horario: hora.trim(), onda, variante, template_nome: t.nome, variaveis: vars2, texto: render(t.corpo, vars2), especialidade: ex.especialidade, profissional_ofertado: ex.profissional, semana_inicio: semIni, semana_fim: semFim, telefone, nome: paciente.trim(), primeiro_nome: primeiro.trim() };
    if (p.profissional_ofertado && prem.ticket.has(p.profissional_ofertado) && p.especialidade) {
      (ticketsEsp.get(semAcento(p.especialidade)) || ticketsEsp.set(semAcento(p.especialidade), []).get(semAcento(p.especialidade))).push(prem.ticket.get(p.profissional_ofertado));
    }
    pend.push(p);
    porData[agendado] = (porData[agendado] || 0) + 1;
    porOnda[onda] = (porOnda[onda] || 0) + 1;
    porVariante[variante] = (porVariante[variante] || 0) + 1;
  }

  // chance / ticket
  const semTicket = new Set();
  const tickNorm = new Map([...prem.ticket].map(([k, v]) => [semAcento(k), v]));
  for (const p of pend) {
    p.chance = prem.chance[p.trilha] ?? 0;
    let tk = null;
    if (p.profissional_ofertado) tk = prem.ticket.get(p.profissional_ofertado) ?? tickNorm.get(semAcento(p.profissional_ofertado)) ?? null;
    if (tk == null && p.especialidade === 'Check-up') tk = tickNorm.get(semAcento('Check-up — clínicos com vaga')) ?? null;
    if (tk == null && p.especialidade === 'Laboratório') tk = tickNorm.get(semAcento('Laboratório (sem agenda)')) ?? null;
    if (tk == null && p.especialidade === 'Eletrocardiograma') tk = tickNorm.get(semAcento('Eletrocardiograma (sem agenda)')) ?? null;
    if (tk == null && p.especialidade) tk = mediana(ticketsEsp.get(semAcento(p.especialidade)) || []);
    if (tk == null) { tk = 100; if (p.profissional_ofertado) semTicket.add(p.profissional_ofertado); }
    p.ticket = tk;
  }

  // contatos deduplicados: trilha_atual = disparo mais prioritário (data, ordem)
  const contatos = new Map();
  for (const p of pend) {
    const c = contatos.get(p.telefone);
    const chave = `${p.agendado_para}|${String(p.ordem).padStart(8, '0')}`;
    if (!c) contatos.set(p.telefone, { telefone: p.telefone, nome: p.nome, primeiro_nome: p.primeiro_nome, trilha_atual: p.trilha, _k: chave, passar_humano: p.trilha === 'A1' });
    else {
      if (chave < c._k) { c._k = chave; c.trilha_atual = p.trilha; }
      if (p.trilha === 'A1') c.passar_humano = true;
    }
    disparos.push(p);
  }
  return { stats, porTrilha, porTemplate, porData, porOnda, porVariante, falhas, semTicket: [...semTicket], prem, contatos: [...contatos.values()].map(({ _k, ...r }) => r), disparos, nomeCampanha };
}

function relatorio(r) {
  const { stats, porTrilha, porTemplate, porData, porOnda, porVariante, falhas, prem } = r;
  const pct = (a, b) => (b ? ((100 * a) / b).toFixed(2) : '0') + '%';
  console.log(`Fonte: ${path.basename(arqCsv)}  |  premissas: ${prem.fonte} (${prem.ticket.size} tickets)`);
  console.log(`Linhas: ${stats.linhas}  casadas: ${stats.casadas} (${pct(stats.casadas, stats.linhas)})  não casadas: ${stats.naoCasadas}  ambíguas: ${stats.ambiguas}`);
  console.log(`Telefones inválidos: ${stats.telInvalidos}  linhas com nº de colunas errado: ${stats.colunasErradas}  variante A/B divergente do template: ${stats.varianteDivergente}`);
  console.log(`Contatos distintos: ${r.contatos.length}  | passar_humano: ${r.contatos.filter((c) => c.passar_humano).length}`);
  console.log('\nPor trilha (linhas / casadas):');
  for (const [k, v] of Object.entries(porTrilha).sort()) console.log(`  ${k.padEnd(4)} ${String(v.linhas).padStart(6)} / ${String(v.casadas).padStart(6)}  ${pct(v.casadas, v.linhas)}`);
  console.log('\nPor template:');
  for (const [k, v] of Object.entries(porTemplate).sort()) console.log(`  ${k.padEnd(30)} ${String(v).padStart(6)}`);
  console.log('\nPor variante:', porVariante, '\nPor onda:', porOnda);
  console.log('\nDistribuição por data de envio:');
  console.log('  ' + Object.entries(porData).sort().map(([d, n]) => `${d.slice(5)}:${n}`).join('  '));
  const f = Object.entries(falhas);
  if (f.length) {
    console.log('\nFalhas por trilha (até 3 exemplos mascarados):');
    for (const [k, v] of f) { console.log(`  ${k}: ${v.length}`); v.slice(0, 3).forEach((e) => console.log(`     - ${e.slice(0, 400)}`)); }
  }
  const comProf = r.disparos.filter((d) => d.profissional_ofertado).length;
  const comSem = r.disparos.filter((d) => d.semana_inicio).length;
  console.log(`\nOfertas com profissional: ${comProf}; com semana-alvo: ${comSem}`);
  if (r.semTicket.length) console.log(`Profissionais sem ticket nas premissas (usado mediana da especialidade ou 100): ${r.semTicket.join(', ')}`);
  const profs = {}; r.disparos.forEach((d) => { if (d.profissional_ofertado) profs[d.profissional_ofertado] = (profs[d.profissional_ofertado] || 0) + 1; });
  console.log(`Profissionais distintos: ${Object.keys(profs).length}`);
}

// ---------- médicos (doctor_id por nome) ----------
const PARTICULAS = new Set(['de', 'da', 'do', 'das', 'dos', 'e']);
const tokensNome = (nome) => semAcento(nome).replace(/\b(dr|dra)\b\.?/g, '').split(/[^a-z]+/).filter((t) => t && !PARTICULAS.has(t));

/**
 * Resolve doctor_id pelo nome do profissional ofertado. Candidatos = cadastros cujo nome contém
 * todas as palavras do nome procurado. Com duplicados (ex.: Dra. Rachel Mattos, Dr. Viriato
 * cadastrados mais de uma vez), prefere o cadastro ativo e não excluído; se ainda houver mais de
 * um, o de nome exato. Só cadastro inativo/excluído → sem doctor_id (o disparador resolve pelo nome).
 * → { achar(nome) → id|null, motivo(nome) → null|'nao_encontrado'|'ambiguo'|'so_inativo' }
 */
export function criarResolverMedico(docs) {
  const base = (docs || []).map((d) => {
    const toks = tokensNome(d.full_name);
    return { id: d.id, toks: new Set(toks), chave: [...toks].sort().join(' '), ativo: d.active !== false && !d.deleted_at };
  });
  const cache = new Map();
  const resolver = (nome) => {
    if (!nome) return { id: null, motivo: null };
    if (cache.has(nome)) return cache.get(nome);
    const toks = tokensNome(nome);
    const cand = toks.length ? base.filter((d) => toks.every((t) => d.toks.has(t))) : [];
    let r;
    if (!cand.length) r = { id: null, motivo: 'nao_encontrado' };
    else {
      const ativos = cand.filter((d) => d.ativo);
      if (!ativos.length) r = { id: null, motivo: 'so_inativo' };
      else if (ativos.length === 1) r = { id: ativos[0].id, motivo: null };
      else {
        const chave = [...toks].sort().join(' ');
        const exatos = ativos.filter((d) => d.chave === chave);
        const ids = [...new Set(exatos.map((d) => d.id))];
        r = ids.length === 1 ? { id: ids[0], motivo: null } : { id: null, motivo: 'ambiguo' };
      }
    }
    cache.set(nome, r);
    return r;
  };
  return {
    achar: (nome) => resolver(nome).id,
    motivo: (nome) => resolver(nome).motivo,
    semDoctorId: () => [...cache].filter(([, v]) => !v.id).map(([k, v]) => ({ nome: k, motivo: v.motivo })),
  };
}

const MOTIVO_TXT = { nao_encontrado: 'nome não encontrado em doctors', ambiguo: 'mais de um cadastro ativo', so_inativo: 'só cadastro inativo/excluído' };
const listarSemDoc = (lista) => lista.map((x) => `${x.nome} (${MOTIVO_TXT[x.motivo] || x.motivo})`).join('; ');

async function lerMedicos() {
  const arq = opt('--medicos-json');
  if (arq) return JSON.parse(fs.readFileSync(arq, 'utf8'));
  if (!process.env.SUPABASE_URL || !process.env.SUPABASE_SERVICE_KEY) throw new Error('--medicos precisa de SUPABASE_URL e SUPABASE_SERVICE_KEY (ou use --medicos-json).');
  const { createClient } = await import('@supabase/supabase-js');
  const sb = createClient(process.env.SUPABASE_URL, process.env.SUPABASE_SERVICE_KEY, { auth: { persistSession: false } });
  const { data, error } = await sb.from('doctors').select('id, full_name, active, deleted_at'); // só leitura
  if (error) throw new Error(`doctors: ${error.message}`);
  return data || [];
}

/** Dry-run: confere o doctor_id de cada profissional ofertado (nada é gravado). */
function conferirMedicos(r, docs) {
  const res = criarResolverMedico(docs);
  const nomes = [...new Set(r.disparos.map((d) => d.profissional_ofertado).filter(Boolean))];
  for (const n of nomes) res.achar(n);
  const sem = res.semDoctorId();
  console.log(`\nMédicos: ${docs.length} cadastros lidos; ${nomes.length - sem.length}/${nomes.length} profissionais com doctor_id.`);
  if (sem.length) console.log(`Profissionais sem doctor_id: ${listarSemDoc(sem)}`);
  return sem;
}

// ---------- gravação ----------
async function gravar(r) {
  if (!process.env.SUPABASE_URL || !process.env.SUPABASE_SERVICE_KEY) throw new Error('Faltam SUPABASE_URL e/ou SUPABASE_SERVICE_KEY no ambiente.');
  const { createClient } = await import('@supabase/supabase-js');
  const sb = createClient(process.env.SUPABASE_URL, process.env.SUPABASE_SERVICE_KEY, { auth: { persistSession: false } });
  const lote = (arr, n = 500) => Array.from({ length: Math.ceil(arr.length / n) }, (_, i) => arr.slice(i * n, i * n + n));
  const ok = (e, ctx) => { if (e) throw new Error(`${ctx}: ${e.message}`); };

  // campanha (find-or-create)
  let { data: camp, error } = await sb.from('crm_campanhas').select('id').eq('nome', r.nomeCampanha).maybeSingle();
  ok(error, 'campanha');
  if (!camp) {
    ({ data: camp, error } = await sb.from('crm_campanhas').insert({ nome: r.nomeCampanha, mes: '2026-12-01', origem: path.basename(arqCsv), status: 'ativa' }).select('id').single());
    ok(error, 'criar campanha');
  }
  const campanhaId = camp.id;

  // médicos (duplicados: prefere o cadastro ativo e não excluído)
  const { data: docs, error: eDocs } = await sb.from('doctors').select('id, full_name, active, deleted_at');
  ok(eDocs, 'doctors');
  const medicos = criarResolverMedico(docs);
  const achaDoc = (nome) => medicos.achar(nome);

  // contatos
  const idPorTel = new Map();
  let nC = 0;
  for (const l of lote(r.contatos)) {
    const rows = l.map((c) => ({ telefone: c.telefone, nome: c.nome, primeiro_nome: c.primeiro_nome, campanha_id: campanhaId, trilha_atual: c.trilha_atual, passar_humano: c.passar_humano }));
    const { data, error: e } = await sb.from('crm_contatos').upsert(rows, { onConflict: 'telefone' }).select('id, telefone');
    ok(e, 'contatos');
    data.forEach((d) => idPorTel.set(d.telefone, d.id));
    nC += l.length; process.stdout.write(`\rcontatos ${nC}/${r.contatos.length}`);
  }
  console.log('');

  // disparos (não sobrescreve status/tentativas/timestamps de quem já foi enviado)
  let nD = 0;
  for (const l of lote(r.disparos)) {
    const rows = l.map((p) => ({
      id_externo: p.id_externo, campanha_id: campanhaId, contato_id: idPorTel.get(p.telefone), trilha: p.trilha,
      prioridade: p.ordem, ordem_no_dia: p.ordem, variante: p.variante, onda: p.onda,
      agendado_para: p.agendado_para, horario_sugerido: p.horario, template_nome: p.template_nome, template_idioma: 'pt_BR',
      variaveis: p.variaveis, texto: p.texto, especialidade: p.especialidade, profissional_ofertado: p.profissional_ofertado,
      doctor_id: achaDoc(p.profissional_ofertado), semana_inicio: p.semana_inicio, semana_fim: p.semana_fim, chance: p.chance, ticket: p.ticket,
    }));
    const { error: e } = await sb.from('crm_disparos').upsert(rows, { onConflict: 'id_externo' });
    ok(e, 'disparos');
    nD += l.length; process.stdout.write(`\rdisparos ${nD}/${r.disparos.length}`);
  }
  console.log('');
  const semDoc = medicos.semDoctorId();
  console.log(`Gravado: campanha ${r.nomeCampanha}, ${nC} contatos, ${nD} disparos.`);
  if (semDoc.length) console.log(`Profissionais sem doctor_id: ${listarSemDoc(semDoc)}`);
}

// ---------- main ----------
if (EH_PRINCIPAL) try {
  if (GRAVAR) { try { (await import('dotenv')).config({ path: path.join(AQUI, '..', '.env') }); } catch { /* opcional */ } }
  const r = arqDeJson ? JSON.parse(fs.readFileSync(arqDeJson, 'utf8')) : await transformar();
  if (!arqDeJson) relatorio(r);
  if (arqSaida) {
    const dest = path.resolve(arqSaida);
    const repo = path.resolve(AQUI, '..', '..');
    if (dest.startsWith(repo + path.sep)) throw new Error('--saida deve apontar para FORA do repositório (dados pessoais).');
    const { prem, ...resto } = r;
    fs.writeFileSync(dest, JSON.stringify(resto), { mode: 0o600 });
    console.log(`\nResultado gravado em ${dest} (contém dados pessoais; apague depois do uso).`);
  }
  if (!GRAVAR && (argv.includes('--medicos') || opt('--medicos-json'))) conferirMedicos(r, await lerMedicos());
  if (GRAVAR) {
    if (!arqDeJson && (r.stats.naoCasadas || r.stats.telInvalidos)) console.log(`Atenção: ${r.stats.naoCasadas} linhas não casadas e ${r.stats.telInvalidos} telefones inválidos ficam de fora.`);
    await gravar(r);
  } else console.log('\n(dry-run: nada foi gravado no banco)');
} catch (e) {
  console.error('Erro:', e.message);
  process.exit(1);
}
