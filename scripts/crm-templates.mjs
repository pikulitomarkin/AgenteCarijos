#!/usr/bin/env node
// Gerencia os templates do CRM (Meta WhatsApp Cloud API).
//   node scripts/crm-templates.mjs --validar
//   node scripts/crm-templates.mjs --enviar [nome ...] --sim-eu-autorizo   (ESCRITA na Meta)
//   node scripts/crm-templates.mjs --sincronizar                            (lê a Meta, grava em crm_templates)
// Variáveis de ambiente: WABA_TOKEN, WABA_ID (--enviar/--sincronizar); SUPABASE_URL, SUPABASE_SERVICE_KEY (--sincronizar).
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const AQUI = path.dirname(fileURLToPath(import.meta.url));
const ARQUIVO = path.join(AQUI, '..', 'data', 'crm_templates.json');
const GRAPH = 'https://graph.facebook.com/v21.0';

async function carregarEnv() {
  try {
    const dotenv = await import('dotenv');
    dotenv.config({ path: path.join(AQUI, '..', '.env') });
  } catch { /* dotenv opcional */ }
}

export function carregarTemplates() {
  return JSON.parse(fs.readFileSync(ARQUIVO, 'utf8'));
}

/** Remove campos auxiliares (prefixo "_") para enviar à Graph API. */
export function paraGraph(t) {
  const limpar = (v) => {
    if (Array.isArray(v)) return v.map(limpar);
    if (v && typeof v === 'object') {
      return Object.fromEntries(Object.entries(v).filter(([k]) => !k.startsWith('_')).map(([k, x]) => [k, limpar(x)]));
    }
    return v;
  };
  return limpar(t);
}

export function validarTemplate(t) {
  const erros = [];
  const err = (m) => erros.push(m);
  if (!/^[a-z0-9_]+$/.test(t.name || '')) err('nome deve ter só minúsculas, números e _');
  if ((t.name || '').length > 512) err('nome > 512');
  if (t.language !== 'pt_BR') err("language deve ser 'pt_BR'");
  if (!['MARKETING', 'UTILITY'].includes(t.category)) err('categoria inválida');
  if (!Array.isArray(t._trilhas) || !t._trilhas.length) err('falta _trilhas');
  const comps = t.components || [];
  const body = comps.find((c) => c.type === 'BODY');
  if (!body) { err('sem BODY'); return erros; }
  const texto = body.text || '';
  if (texto.length > 1024) err(`corpo com ${texto.length} caracteres (> 1024)`);
  if (/^\s*\{\{/.test(texto)) err('corpo não pode começar com variável');
  if (/\}\}[\s.!?,;:]*$/.test(texto)) err('corpo não pode terminar com variável');
  const vars = [...texto.matchAll(/\{\{(\d+)\}\}/g)].map((m) => Number(m[1]));
  const unicas = [...new Set(vars)].sort((a, b) => a - b);
  unicas.forEach((n, i) => { if (n !== i + 1) err('variáveis devem ser sequenciais a partir de {{1}}'); });
  if (/\{\{\d+\}\}\s*\{\{\d+\}\}/.test(texto) && false) err('variáveis adjacentes');
  if (/\n{3,}/.test(texto) || /[\t]/.test(texto)) err('corpo com tabs ou mais de 2 quebras de linha seguidas');
  if (unicas.length) {
    const ex = body.example?.body_text?.[0];
    if (!ex) err('faltam exemplos (example.body_text)');
    else {
      if (ex.length !== unicas.length) err(`exemplos (${ex.length}) != variáveis (${unicas.length})`);
      if (ex.some((e) => !String(e).trim())) err('exemplo vazio');
    }
  } else if (body.example) err('BODY sem variáveis não deve ter example');
  const footer = comps.find((c) => c.type === 'FOOTER');
  if (footer) {
    if ((footer.text || '').length > 60) err(`rodapé com ${footer.text.length} caracteres (> 60)`);
    if (/\{\{/.test(footer.text)) err('rodapé não aceita variáveis');
  }
  const bt = comps.find((c) => c.type === 'BUTTONS');
  if (bt) {
    if (!bt.buttons?.length || bt.buttons.length > 3) err('quick reply: use de 1 a 3 botões');
    for (const b of bt.buttons || []) {
      if (b.type !== 'QUICK_REPLY') err(`botão "${b.text}" não é QUICK_REPLY`);
      if (!b.text || b.text.length > 25) err(`botão "${b.text}" com ${b.text?.length} caracteres (> 25)`);
    }
    const textos = (bt.buttons || []).map((b) => b.text);
    if (new Set(textos).size !== textos.length) err('botões repetidos');
  }
  if (t.category === 'MARKETING') {
    if (!footer) err('MARKETING deve ter rodapé de opt-out');
    if (!(bt?.buttons || []).some((b) => b._opt_out)) err('MARKETING deve ter botão com _opt_out');
  }
  return erros;
}

function validar() {
  const ts = carregarTemplates();
  let ruins = 0;
  const nomes = new Set();
  for (const t of ts) {
    const e = validarTemplate(t);
    if (nomes.has(t.name)) e.push('nome duplicado');
    nomes.add(t.name);
    if (e.length) { ruins++; console.log(`FALHOU  ${t.name}`); e.forEach((m) => console.log(`   - ${m}`)); }
    else console.log(`ok      ${t.name} (${t.category}; trilhas ${t._trilhas.join(',')}; corpo ${t.components[0].text.length} car.)`);
  }
  console.log(`\n${ts.length} templates, ${ruins} com problema.`);
  return ruins === 0;
}

async function graph(metodo, url, corpo) {
  // WABA_DRY_RUN=1 (E2E): nenhuma escrita sai para a Meta.
  if (metodo !== 'GET' && ['1', 'true', 'sim', 'yes'].includes(String(process.env.WABA_DRY_RUN || '').trim().toLowerCase())) {
    console.log(`[DRY-RUN] ${metodo} ${url.replace(/\?.*$/, '')}: NÃO enviado à Meta`);
    return { ok: true, status: 200, json: { id: 'DRYRUN', status: 'DRY_RUN' } };
  }
  const r = await fetch(url, {
    method: metodo,
    headers: { Authorization: `Bearer ${process.env.WABA_TOKEN}`, 'Content-Type': 'application/json' },
    body: corpo ? JSON.stringify(corpo) : undefined,
  });
  const j = await r.json().catch(() => ({}));
  return { ok: r.ok, status: r.status, json: j };
}

async function enviar(args) {
  if (!args.includes('--sim-eu-autorizo')) {
    console.error('Recusado: o envio cria templates na Meta. Rode de novo com --sim-eu-autorizo.');
    process.exit(2);
  }
  if (!process.env.WABA_TOKEN || !process.env.WABA_ID) { console.error('Faltam WABA_TOKEN e/ou WABA_ID no ambiente.'); process.exit(2); }
  if (!validar()) { console.error('Corrija a validação antes de enviar.'); process.exit(1); }
  const nomes = args.filter((a) => !a.startsWith('--'));
  const ts = carregarTemplates().filter((t) => !nomes.length || nomes.includes(t.name));
  if (!ts.length) { console.error('Nenhum template selecionado.'); process.exit(1); }
  for (const t of ts) {
    const r = await graph('POST', `${GRAPH}/${process.env.WABA_ID}/message_templates`, paraGraph({ name: t.name, language: t.language, category: t.category, components: t.components }));
    if (r.ok) console.log(`criado   ${t.name} id=${r.json.id} status=${r.json.status}`);
    else console.log(`ERRO     ${t.name} http=${r.status} ${r.json?.error?.error_user_msg || r.json?.error?.message || ''}`);
  }
}

async function sincronizar() {
  if (!process.env.WABA_TOKEN || !process.env.WABA_ID) { console.error('Faltam WABA_TOKEN e/ou WABA_ID.'); process.exit(2); }
  if (!process.env.SUPABASE_URL || !process.env.SUPABASE_SERVICE_KEY) { console.error('Faltam SUPABASE_URL e/ou SUPABASE_SERVICE_KEY.'); process.exit(2); }
  const { createClient } = await import('@supabase/supabase-js');
  const sb = createClient(process.env.SUPABASE_URL, process.env.SUPABASE_SERVICE_KEY, { auth: { persistSession: false } });
  const locais = new Map(carregarTemplates().map((t) => [t.name, t]));
  const daMeta = [];
  let url = `${GRAPH}/${process.env.WABA_ID}/message_templates?limit=100&fields=id,name,status,category,language,components,rejected_reason`;
  while (url) {
    const r = await graph('GET', url);
    if (!r.ok) { console.error(`Erro ao listar templates: http ${r.status} ${r.json?.error?.message || ''}`); process.exit(1); }
    daMeta.push(...(r.json.data || []));
    url = r.json.paging?.next || null;
  }
  const linhas = [];
  const vistos = new Set();
  for (const m of daMeta) {
    if (!locais.has(m.name) && !m.name.startsWith('crm_')) continue; // só os do CRM
    const l = locais.get(m.name);
    vistos.add(m.name);
    const corpo = (m.components || []).find((c) => c.type === 'BODY')?.text || null;
    linhas.push({
      nome: m.name, categoria: m.category, idioma: m.language, status: m.status,
      trilhas: l?._trilhas || null, corpo, componentes: m.components || null, meta_id: m.id,
      motivo_rejeicao: m.rejected_reason && m.rejected_reason !== 'NONE' ? m.rejected_reason : null,
      atualizado_em: new Date().toISOString(),
    });
  }
  for (const [nome, l] of locais) {
    if (vistos.has(nome)) continue;
    linhas.push({
      nome, categoria: l.category, idioma: l.language, status: 'NAO_ENVIADO', trilhas: l._trilhas,
      corpo: l.components.find((c) => c.type === 'BODY').text, componentes: paraGraph(l).components,
      meta_id: null, motivo_rejeicao: null, atualizado_em: new Date().toISOString(),
    });
  }
  const { error } = await sb.from('crm_templates').upsert(linhas, { onConflict: 'nome' });
  if (error) { console.error('Erro no upsert:', error.message); process.exit(1); }
  const cont = {};
  linhas.forEach((l) => { cont[l.status] = (cont[l.status] || 0) + 1; });
  console.log(`crm_templates atualizada: ${linhas.length} linhas`, cont);
}

const args = process.argv.slice(2);
await carregarEnv();
if (args.includes('--validar')) process.exit(validar() ? 0 : 1);
else if (args.includes('--enviar')) await enviar(args.filter((a) => a !== '--enviar'));
else if (args.includes('--sincronizar')) await sincronizar();
else {
  console.log('Uso:\n  --validar\n  --enviar [nome ...] --sim-eu-autorizo\n  --sincronizar');
  process.exit(1);
}
