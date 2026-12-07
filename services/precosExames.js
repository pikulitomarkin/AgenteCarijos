/**
 * Regras de preço e desconto dos exames — cópia das regras de api/_lib/gestao/precos.js do site
 * (aba Gestão), adaptada ao formato dos itens de data/exames_carijos.json. O worker é publicado
 * sozinho no VPS, sem a pasta api/: por isso a lógica é copiada, e tests/unit.test.mjs compara as
 * duas quando o site está ao lado (repositório de desenvolvimento).
 *
 * Preço de um item:
 *   - Raio-X e complementares (ECG, EEG, espirometria, prova de função pulmonar): mesmo valor em
 *     qualquer forma de pagamento, conforme a tabela — Particular ou Convênio.
 *   - Laboratório: valor da forma de pagamento — 0 Dinheiro/PIX, 1 Débito, 2 Crédito 1x, 3 Crédito 2x.
 *     Sempre pela tabela particular (convênio no laboratório: a recepção confirma a cobertura).
 *
 * Desconto: acima de R$ 100 até 5%; acima de R$ 150 até 10%; acima de R$ 200 até 15%; acima de
 * R$ 500 até 20% — sobre o total em Dinheiro/PIX, vale para todas as formas e é aplicado na recepção.
 */

export const FORMAS_TABELA = ['Dinheiro/PIX', 'Débito', 'Crédito 1x', 'Crédito 2x'];
/** Chave de cada forma em item.precos (laboratório). */
export const CHAVES_FORMA = ['dinheiro', 'debito', 'credito1x', 'credito2x'];

export const round2 = v => Math.round((Number(v) || 0) * 100) / 100;

/** Desconto máximo (%) permitido sem autorização para um total em Dinheiro/PIX. */
export function descontoMaximo(bruto) {
  const t = Number(bruto) || 0;
  return t > 500 ? 20 : t > 200 ? 15 : t > 150 ? 10 : t > 100 ? 5 : 0;
}

export const ehLaboratorio = (item) => item?.grupo === 'Laboratório';

/**
 * Preço de um item de data/exames_carijos.json. forma: 0..3. convenio: tabela Convênio (só imagem/
 * complementares; laboratório é sempre particular). Devolve null se o item não tiver valor.
 */
export function precoItem(item, { convenio = false, forma = 0 } = {}) {
  if (!item) return null;
  if (ehLaboratorio(item)) {
    const v = item.precos?.[CHAVES_FORMA[forma]];
    return v == null ? null : Number(v);
  }
  const v = convenio ? item.valor_convenio : item.valor_particular;
  return v == null ? null : Number(v);
}

/**
 * Valores de uma lista de itens já com preço resolvido, nas 4 formas de pagamento.
 * @param linhas [{ valor: number|null (Dinheiro/PIX ou valor único), precos?: [4 valores] (laboratório) }]
 * @returns {{ total: number, formas: Array<{forma, total, parcela?}>, desconto_max_pct: number, sem_valor: number }}
 *   total = total em Dinheiro/PIX (base da regra de desconto). Itens sem valor ficam fora (sem_valor).
 */
export function totaisPorForma(linhas) {
  const lista = (linhas || []).filter(l => l && l.valor != null);
  const formas = FORMAS_TABELA.map((forma, k) => {
    const total = round2(lista.reduce((s, l) => s + Number(Array.isArray(l.precos) ? (l.precos[k] ?? l.valor) : l.valor), 0));
    return k === 3 ? { forma, total, parcela: round2(total / 2) } : { forma, total };
  });
  const total = formas[0].total;
  return { total, formas, desconto_max_pct: descontoMaximo(total), sem_valor: (linhas || []).length - lista.length };
}

/** Frase do desconto da regra (PDF e agente). null quando o total não dá direito a desconto. */
export function textoDesconto(totalDinheiro) {
  const pct = descontoMaximo(totalDinheiro);
  return pct > 0 ? `Na recepção, este orçamento pode ter até ${pct}% de desconto` : null;
}
