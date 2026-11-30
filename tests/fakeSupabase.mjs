// Supabase simulado em memória para os testes do CRM (sem rede).
// Cobre o que o agente usa: select/insert/update/upsert/delete, eq/neq/in/is/not/gt/gte/lt/lte,
// order (várias colunas, nulls last), limit/range, single/maybeSingle e count.
import { randomUUID } from 'node:crypto';

function parseLista(v) {
  // '("cancelado","bloqueado")' → ['cancelado','bloqueado']
  return String(v).replace(/^\(|\)$/g, '').split(',').map(s => s.trim().replace(/^"|"$/g, ''));
}

const igual = (a, b) => a === b || (a != null && b != null && String(a) === String(b));
const cmp = (a, b) => (typeof a === 'number' && typeof b === 'number' ? a - b : String(a).localeCompare(String(b)));

export function criarBanco(inicial = {}, { tabelasAusentes = [], defaults = {} } = {}) {
  const tabelas = {};
  for (const [t, linhas] of Object.entries(inicial)) tabelas[t] = linhas.map(l => ({ ...(defaults[t] || {}), ...l }));
  const acessos = [];
  const ausentes = new Set(tabelasAusentes);

  function tabela(nome) {
    if (!tabelas[nome]) tabelas[nome] = [];
    return tabelas[nome];
  }

  function from(nome) {
    const q = { op: 'select', payload: null, filtros: [], ordens: [], limite: null, faixa: null, unico: null, retornar: false, count: null, upsert: null };
    const aplicaFiltros = (linhas) => linhas.filter(r => q.filtros.every(f => f(r)));
    const executar = () => {
      acessos.push({ tabela: nome, op: q.op });
      if (ausentes.has(nome)) return { data: null, error: { code: '42P01', message: `relation "${nome}" does not exist` } };
      const t = tabela(nome);
      let data;
      if (q.op === 'insert' || q.op === 'upsert') {
        const linhas = (Array.isArray(q.payload) ? q.payload : [q.payload]).map(l => ({ ...l }));
        data = [];
        for (const l of linhas) {
          const chave = q.upsert?.onConflict;
          const existente = chave ? t.find(r => igual(r[chave], l[chave])) : null;
          if (existente) {
            if (q.upsert.ignoreDuplicates) continue;
            Object.assign(existente, l);
            data.push({ ...existente });
          } else {
            const nova = { id: randomUUID(), created_at: new Date().toISOString(), ...(defaults[nome] || {}), ...l };
            t.push(nova);
            data.push({ ...nova });
          }
        }
      } else if (q.op === 'update') {
        const alvo = aplicaFiltros(t);
        for (const r of alvo) Object.assign(r, q.payload);
        data = alvo.map(r => ({ ...r }));
      } else if (q.op === 'delete') {
        const alvo = new Set(aplicaFiltros(t));
        data = [...alvo].map(r => ({ ...r }));
        tabelas[nome] = t.filter(r => !alvo.has(r));
      } else {
        data = aplicaFiltros(t).map(r => ({ ...r }));
        if (q.ordens.length) {
          data.sort((a, b) => {
            for (const o of q.ordens) {
              const va = a[o.col], vb = b[o.col];
              if (va == null && vb == null) continue;
              if (va == null) return o.nullsFirst ? -1 : 1;
              if (vb == null) return o.nullsFirst ? 1 : -1;
              const c = cmp(va, vb);
              if (c) return o.asc ? c : -c;
            }
            return 0;
          });
        }
      }
      const count = data.length;
      if (q.faixa) data = data.slice(q.faixa[0], q.faixa[1] + 1);
      if (q.limite != null) data = data.slice(0, q.limite);
      if (q.op !== 'select' && !q.retornar) data = null;
      if (q.unico) {
        if (data.length > 1) return { data: null, error: { message: 'mais de uma linha' } };
        if (!data.length) return q.unico === 'single' ? { data: null, error: { message: 'nenhuma linha' } } : { data: null, error: null };
        return { data: data[0], error: null };
      }
      return { data, error: null, count: q.count ? count : null };
    };

    const b = {
      select(_cols, opts) { if (q.op !== 'select') q.retornar = true; if (opts?.count) q.count = true; return b; },
      insert(p) { q.op = 'insert'; q.payload = p; return b; },
      upsert(p, opts = {}) { q.op = 'upsert'; q.payload = p; q.upsert = opts; return b; },
      update(p) { q.op = 'update'; q.payload = p; return b; },
      delete() { q.op = 'delete'; return b; },
      eq(c, v) { q.filtros.push(r => igual(r[c], v)); return b; },
      neq(c, v) { q.filtros.push(r => r[c] != null && !igual(r[c], v)); return b; },
      in(c, vs) { q.filtros.push(r => vs.some(v => igual(r[c], v))); return b; },
      is(c, v) { q.filtros.push(r => (v === null ? r[c] == null : r[c] === v)); return b; },
      not(c, op, v) {
        if (op === 'is') q.filtros.push(r => (v === null ? r[c] != null : r[c] !== v));
        else if (op === 'in') { const l = parseLista(v); q.filtros.push(r => r[c] != null && !l.some(x => igual(r[c], x))); }
        else if (op === 'eq') q.filtros.push(r => r[c] != null && !igual(r[c], v));
        return b;
      },
      gt(c, v) { q.filtros.push(r => r[c] != null && cmp(r[c], v) > 0); return b; },
      gte(c, v) { q.filtros.push(r => r[c] != null && cmp(r[c], v) >= 0); return b; },
      lt(c, v) { q.filtros.push(r => r[c] != null && cmp(r[c], v) < 0); return b; },
      lte(c, v) { q.filtros.push(r => r[c] != null && cmp(r[c], v) <= 0); return b; },
      ilike(c, v) { const re = new RegExp(`^${String(v).replace(/%/g, '.*')}$`, 'i'); q.filtros.push(r => re.test(String(r[c] ?? ''))); return b; },
      or() { return b; },
      order(c, opts = {}) { q.ordens.push({ col: c, asc: opts.ascending !== false, nullsFirst: opts.nullsFirst ?? (opts.ascending === false) }); return b; },
      limit(n) { q.limite = n; return b; },
      range(a, z) { q.faixa = [a, z]; return b; },
      single() { q.unico = 'single'; return b; },
      maybeSingle() { q.unico = 'maybe'; return b; },
      then(res, rej) { return Promise.resolve().then(executar).then(res, rej); },
    };
    return b;
  }

  return { from, tabelas, acessos, tabela };
}

/** Troca o supabase.from do módulo real pelo do banco simulado durante fn. */
export async function comBanco(supabase, banco, fn) {
  const original = supabase.from;
  supabase.from = banco.from;
  try { return await fn(banco); } finally { supabase.from = original; }
}
