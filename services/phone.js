/**
 * Telefones no sistema aparecem em formatos diferentes: a recepção/site guardam
 * só dígitos locais (ex: 31982345678), já o WhatsApp entrega 55 + DDD + número e,
 * em muitos números de BH, SEM o 9º dígito (ex: 553182345678). Qualquer busca por
 * telefone precisa considerar todas essas variantes, senão não acha o paciente.
 */

/** Dígitos locais (DDD + número), sem o 55 do país. */
export function localDigits(phone) {
  let d = String(phone || '').replace(/\D/g, '');
  if (d.startsWith('55') && d.length >= 12) d = d.slice(2);
  return d;
}

/** Formato local canônico do sistema: DDD + 9 + número (11 dígitos) quando for celular. */
export function canonicalLocal(phone) {
  const l = localDigits(phone);
  if (l.length === 10 && /[6-9]/.test(l[2])) return l.slice(0, 2) + '9' + l.slice(2);
  return l;
}

/** Formato para enviar ao WhatsApp: 55 + DDD + número. */
export function toWaPhone(phone) {
  const l = localDigits(phone);
  if (l.length === 10 || l.length === 11) return '55' + l;
  return String(phone || '').replace(/\D/g, '');
}

/** Todas as formas pelas quais o mesmo número pode estar gravado. */
export function phoneVariants(phone) {
  const l = localDigits(phone);
  if (!l) return [];
  const set = new Set([l, '55' + l]);
  if (l.length === 11 && l[2] === '9') {
    const sem9 = l.slice(0, 2) + l.slice(3);
    set.add(sem9); set.add('55' + sem9);
  }
  if (l.length === 10 && /[6-9]/.test(l[2])) {
    const com9 = l.slice(0, 2) + '9' + l.slice(2);
    set.add(com9); set.add('55' + com9);
  }
  return [...set];
}

export function samePhone(a, b) {
  const va = new Set(phoneVariants(a));
  return phoneVariants(b).some(v => va.has(v));
}
