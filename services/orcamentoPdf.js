import PDFDocument from 'pdfkit';
import { fileURLToPath } from 'url';
import { TABELA } from './exames.js';

/**
 * PDF do orçamento de exames, no layout do modelo "Orçamento Rápido Carijós" da recepção:
 * cabeçalho com logo, paciente/data, lista de exames com o código de preparo, formas de pagamento,
 * total à vista e o preparo agrupado por código. Sem o aviso de "modo teste" e sem a faixa de
 * desconto (é informação interna da recepção).
 *
 * Acréscimo das formas de pagamento sobre o valor à vista (%), ajustável sem mexer no código:
 *   ORCAMENTO_TAXAS='{"debito":2.29,"credito1x":5.15,"credito2x":10.38}'
 */
const asset = (p) => fileURLToPath(new URL(`../assets/${p}`, import.meta.url));
const FONT = asset('fonts/NotoSans-Regular.ttf');
const FONT_B = asset('fonts/NotoSans-Bold.ttf');
const LOGO = asset('logo-carijos.jpg');

const TAXAS_PADRAO = { debito: 2.29, credito1x: 5.15, credito2x: 10.38 };
function taxas() {
  try { return { ...TAXAS_PADRAO, ...JSON.parse(process.env.ORCAMENTO_TAXAS || '{}') }; } catch { return TAXAS_PADRAO; }
}

const C = {
  text: '#1f2933', muted: '#5f6b7a', line: '#d5dae1', soft: '#f1f3f5', green: '#2f8a3b',
  badge: { P1: '#4a5a73', P2: '#5b4a8a', P3: '#3d6b8a', P4: '#7a3b5c', Livre: '#ffffff' },
  card: { P1: '#eceff3', P2: '#efedf5', P3: '#ebf1f5', P4: '#f4eaf0' },
};

export const brl = (v) => `R$ ${Number(v).toLocaleString('pt-BR', { minimumFractionDigits: 2, maximumFractionDigits: 2 })}`;
const hoje = () => new Date().toLocaleDateString('pt-BR', { timeZone: 'America/Sao_Paulo' });

/** Formas de pagamento a partir do total à vista. */
export function formasPagamento(total) {
  const t = taxas();
  const r = (pct) => Math.round(total * (1 + pct / 100) * 100) / 100;
  return [
    { forma: 'Dinheiro/PIX', valor: total },
    { forma: 'Débito', valor: r(t.debito) },
    { forma: 'Crédito 1x', valor: r(t.credito1x) },
    { forma: 'Crédito 2x', valor: r(t.credito2x), parcela: Math.round(r(t.credito2x) / 2 * 100) / 100 },
  ];
}

/**
 * @param {object} o
 * @param {string} o.paciente
 * @param {string} [o.pagamento]  ex: "Particular" ou "Convênio Unimed"
 * @param {Array<{exame:string, preparo:string|null, valor:number|null, tipo?:string}>} o.itens  preparo = 'P1'..'P4' ou null
 * @param {string[]} [o.naoIncluidos]  pedidos que não entraram (ambíguos, não encontrados, fora da tabela)
 * @returns {Promise<Buffer>}
 */
export function gerarOrcamentoPdf({ paciente, pagamento, itens, naoIncluidos = [], data = hoje() }) {
  const doc = new PDFDocument({ size: 'A4', margins: { top: 40, bottom: 60, left: 48, right: 48 }, bufferPages: true,
    info: { Title: 'Orçamento Rápido Carijós', Author: 'Grupo Carijós' } });
  doc.registerFont('R', FONT); doc.registerFont('B', FONT_B);
  const chunks = [];
  doc.on('data', (c) => chunks.push(c));
  const done = new Promise((res) => doc.on('end', () => res(Buffer.concat(chunks))));

  const L = doc.page.margins.left, W = doc.page.width - L - doc.page.margins.right;
  const bottom = () => doc.page.height - doc.page.margins.bottom;
  const ensure = (h) => { if (doc.y + h > bottom()) { doc.addPage(); doc.y = doc.page.margins.top; } };

  // Cabeçalho
  doc.image(LOGO, L, 40, { width: 92 });
  doc.font('B').fontSize(16).fillColor(C.text).text('Recepção Carijós – Orçamento de exames', L + 104, 44, { width: W - 104 });
  doc.font('R').fontSize(9).fillColor(C.muted).text('Orçamento • Liberação • Caixa', L + 104, 66);

  // Paciente / data
  let y = 96;
  const boxH = pagamento ? 40 : 28;
  doc.roundedRect(L, y, W, boxH, 8).lineWidth(0.8).strokeColor(C.line).stroke();
  doc.fontSize(10).fillColor(C.text);
  doc.font('B').text('Paciente: ', L + 12, y + 8, { continued: true }).font('R').text(paciente || '—');
  const dataTxt = `Data: ${data}`;
  doc.font('B').text('Data: ', L + W - 12 - doc.font('R').widthOfString(dataTxt) - 2, y + 8, { continued: true }).font('R').text(data);
  if (pagamento) doc.font('R').fontSize(9).fillColor(C.muted).text(pagamento, L + 12, y + 23);
  doc.y = y + boxH + 10;

  // Itens
  const badge = (code, x, yy) => {
    const label = code || 'Livre';
    doc.font('B').fontSize(7.5);
    const w = Math.max(26, doc.widthOfString(label) + 10);
    if (code) doc.roundedRect(x, yy, w, 14, 3).fill(C.badge[code] || C.badge.P1);
    else doc.roundedRect(x, yy, w, 14, 3).lineWidth(0.7).fillAndStroke('#ffffff', '#b8bfc9');
    doc.fillColor(code ? '#ffffff' : C.muted).text(label, x, yy + 2.6, { width: w, align: 'center' });
    return w;
  };
  for (const it of itens) {
    ensure(26);
    const yy = doc.y;
    const bw = badge(it.preparo, L + 2, yy + 4);
    const valor = it.valor == null ? 'Consultar' : brl(it.valor);
    doc.font('B').fontSize(10).fillColor(C.text);
    const vw = doc.widthOfString(valor);
    doc.text(valor, L + W - vw, yy + 4, { lineBreak: false });
    doc.font('R').fontSize(10).fillColor(C.text);
    const nameW = W - bw - vw - 24;
    const h = doc.heightOfString(it.exame, { width: nameW });
    doc.text(it.exame, L + bw + 12, yy + 4, { width: nameW });
    const rowH = Math.max(22, h + 8);
    doc.moveTo(L, yy + rowH).lineTo(L + W, yy + rowH).dash(2, { space: 2 }).lineWidth(0.6).strokeColor(C.line).stroke().undash();
    doc.y = yy + rowH + 2;
  }

  const comValor = itens.filter(i => i.valor != null);
  const total = Math.round(comValor.reduce((s, i) => s + i.valor, 0) * 100) / 100;
  const aConfirmar = itens.length - comValor.length;

  // Subtotal
  ensure(30);
  doc.y += 8;
  doc.font('R').fontSize(10).fillColor(C.muted).text('Subtotal', L, doc.y, { continued: false });
  doc.text(brl(total), L, doc.y - doc.currentLineHeight(), { width: W, align: 'right' });
  if (aConfirmar) {
    doc.fontSize(8.5).fillColor(C.muted).text(`${aConfirmar === 1 ? '1 exame' : `${aConfirmar} exames`} com valor a confirmar na recepção (fora do total).`, L, doc.y + 2);
  }
  doc.y += 10;

  // Formas de pagamento
  const formas = formasPagamento(total);
  const rowH = 22, tH = rowH * (formas.length + 1);
  ensure(tH + 70);
  y = doc.y;
  doc.roundedRect(L, y, W, tH, 8).lineWidth(0.8).strokeColor(C.line).stroke();
  const colV = L + W * 0.55, colT = L + W - 12;
  doc.font('R').fontSize(8.5).fillColor(C.muted);
  doc.text('Forma de pagamento', L + 12, y + 7);
  doc.text('Valor', colV, y + 7, { width: 100, align: 'right' });
  doc.text('Total', colT - 100, y + 7, { width: 100, align: 'right' });
  formas.forEach((f, i) => {
    const ry = y + rowH * (i + 1);
    doc.moveTo(L, ry).lineTo(L + W, ry).lineWidth(0.6).strokeColor(C.line).stroke();
    doc.font('R').fontSize(10).fillColor(C.text).text(f.forma, L + 12, ry + 6);
    doc.text(f.parcela ? `2x ${brl(f.parcela)}` : brl(f.valor), colV - 40, ry + 6, { width: 140, align: 'right' });
    doc.font('B').text(brl(f.valor), colT - 120, ry + 6, { width: 120, align: 'right' });
  });
  doc.y = y + tH + 8;
  doc.moveTo(L, doc.y).lineTo(L + W, doc.y).lineWidth(1.6).strokeColor(C.text).stroke();
  y = doc.y + 6;
  doc.font('R').fontSize(9.5).fillColor(C.text).text(`${itens.length} ${itens.length === 1 ? 'exame' : 'exames'}`, L, y);
  doc.fontSize(8.5).fillColor(C.muted).text('Dinheiro/PIX', L, y, { width: W, align: 'right' });
  doc.font('B').fontSize(20).fillColor(C.text).text(brl(total), L, y + 12, { width: W, align: 'right' });
  doc.y = y + 44;

  // Não incluídos
  if (naoIncluidos.length) {
    const txt = `Não incluídos neste orçamento (confirmar com a recepção pelo (31) 3222-1000): ${naoIncluidos.join(' • ')}`;
    doc.font('R').fontSize(9);
    const h = doc.heightOfString(txt, { width: W - 24 }) + 14;
    ensure(h + 6);
    const by = doc.y;
    doc.roundedRect(L, by, W, h, 6).fill('#fff6e5');
    doc.fillColor('#7a5200').text(txt, L + 12, by + 7, { width: W - 24 });
    doc.y = by + h + 10;
  }

  // Preparo
  const grupos = {};
  for (const it of itens) if (it.preparo) (grupos[it.preparo] ||= []).push(it.exame);
  ensure(60);
  doc.y += 6;
  doc.font('B').fontSize(9).fillColor(C.muted).text('PREPARO DOS EXAMES', L, doc.y, { characterSpacing: 0.6 });
  doc.y += 6;
  for (const [code, exames] of Object.entries(grupos)) {
    const p = TABELA.preparos[code];
    if (!p) continue;
    const nomes = exames.join(' • ');
    doc.font('R').fontSize(8.5);
    const hNomes = doc.heightOfString(nomes, { width: W - 28 });
    doc.fontSize(9.5);
    const hBul = p.orientacoes.reduce((s, o) => s + doc.heightOfString(o, { width: W - 44 }) + 2, 0);
    const h = 30 + hNomes + 6 + hBul + 8;
    ensure(h + 8);
    const by = doc.y;
    doc.roundedRect(L, by, W, h, 6).fill(C.card[code] || C.soft);
    doc.rect(L, by, 3.5, h).fill(C.badge[code] || C.badge.P1);
    const bw = badge(code, L + 14, by + 9);
    doc.font('B').fontSize(10).fillColor(C.text).text(p.titulo, L + 14 + bw + 8, by + 8.5, { width: W - bw - 40 });
    doc.font('R').fontSize(8.5).fillColor(C.muted).text(nomes, L + 14, by + 28, { width: W - 28 });
    let yy = by + 28 + hNomes + 6;
    doc.fontSize(9.5).fillColor(C.text);
    for (const o of p.orientacoes) {
      doc.circle(L + 22, yy + 6, 1.8).fill(C.text);
      doc.fillColor(C.text).text(o, L + 30, yy, { width: W - 44 });
      yy = doc.y + 2;
    }
    doc.y = by + h + 8;
  }
  const extras = [];
  if (itens.some(i => !i.preparo)) extras.push({ check: true, t: Object.keys(grupos).length ? 'Os demais exames não precisam de preparo.' : 'Estes exames não precisam de preparo.' });
  if (itens.some(i => /eletrocardiograma/i.test(i.exame))) extras.push({ t: 'Eletrocardiograma: não passar creme ou hidratante no tórax no dia e vir com roupa fácil de abrir.' });
  if (TABELA.regra_pedido_medico) extras.push({ t: TABELA.regra_pedido_medico });
  for (const e of extras) {
    ensure(18);
    const yy = doc.y;
    if (e.check) {
      doc.moveTo(L + 4, yy + 6).lineTo(L + 7, yy + 9.5).lineTo(L + 13, yy + 2.5).lineWidth(1.4).strokeColor(C.green).stroke();
      doc.font('R').fontSize(9.5).fillColor(C.green).text(e.t, L + 18, yy, { width: W - 18 });
    } else {
      doc.font('R').fontSize(9).fillColor(C.muted).text(e.t, L + 18, yy, { width: W - 18 });
    }
    doc.y += 3;
  }

  // Como é o atendimento
  const tipos = [...new Set(itens.map(i => i.tipo).filter(Boolean))];
  const atend = tipos.map(t => TABELA.atendimento?.[t] && { tipo: t, ...TABELA.atendimento[t] }).filter(Boolean);
  if (atend.length) {
    ensure(40);
    doc.y += 8;
    doc.font('B').fontSize(9).fillColor(C.muted).text('ATENDIMENTO', L, doc.y, { characterSpacing: 0.6 });
    doc.y += 4;
    for (const a of atend) {
      ensure(30);
      doc.font('B').fontSize(9.5).fillColor(C.text).text(`${a.tipo}: `, L, doc.y, { continued: true })
        .font('R').text(`${a.forma}. ${a.horario}.${a.tipo === 'Raio-X' && a.atencao ? ` ${a.atencao}` : ''}`, { width: W });
      doc.y += 2;
    }
  }

  // Rodapé em todas as páginas
  const range = doc.bufferedPageRange();
  for (let i = range.start; i < range.start + range.count; i++) {
    doc.switchToPage(i);
    doc.page.margins.bottom = 0; // senão o texto do rodapé (abaixo da margem) abre página nova
    const fy = doc.page.height - 50;
    doc.moveTo(L, fy - 8).lineTo(L + W, fy - 8).lineWidth(0.6).strokeColor(C.line).stroke();
    doc.font('R').fontSize(7.5).fillColor(C.muted);
    doc.text('Rua Carijós, 141 – Centro (Praça Sete) – BH – MG • (31) 3217-4500 • (31) 3222-1000 • grupocarijos@grupocarijos.com.br', L, fy, { width: W, align: 'center', lineBreak: false });
    doc.text('Trazer pedido médico, documento com foto e carteirinha do convênio (se houver). Valores sujeitos a confirmação no dia do atendimento.', L, fy + 11, { width: W, align: 'center', lineBreak: false });
  }
  doc.end();
  return done;
}

/** Nome de arquivo seguro: Orcamento-Carijos-Maria-Silva-26-11-2026.pdf */
export function nomeArquivo(paciente, data = hoje()) {
  const slug = String(paciente || 'paciente').normalize('NFD').replace(/[̀-ͯ]/g, '')
    .replace(/[^A-Za-z0-9]+/g, '-').replace(/^-|-$/g, '').slice(0, 40) || 'paciente';
  return `Orcamento-Carijos-${slug}-${data.replace(/\//g, '-')}.pdf`;
}
