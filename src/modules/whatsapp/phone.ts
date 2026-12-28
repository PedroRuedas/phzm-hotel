/**
 * Forma única do número no WhatsApp (o `wa_id` da Meta): só dígitos, com o código do país.
 * Leva o E.164 do `Guest.phone` (`+5511987654321`) e o `from`/`wa_id` que a Meta manda
 * (muitas vezes o celular brasileiro sem o nono dígito, `551187654321`) ao mesmo valor, para
 * o hash de busca (`lookupHash`) e a supressão casarem. Pura.
 *
 * Celular brasileiro de 12 dígitos (`55` + DDD + 8 dígitos começando de 6 a 9) ganha o `9`
 * depois do DDD; fixo (começa de 2 a 5) fica como está. Fora disso, só tira o que não é dígito.
 * Menos de 8 ou mais de 15 dígitos (limite do E.164) → `null`.
 */
export function normalizeWaId(phone: string): string | null {
  const digits = phone.replace(/\D/g, '');
  if (digits.length < 8 || digits.length > 15) return null;
  if (digits.length === 12 && digits.startsWith('55') && /^[6-9]$/.test(digits[4] ?? '')) {
    return `${digits.slice(0, 4)}9${digits.slice(4)}`;
  }
  return digits;
}
