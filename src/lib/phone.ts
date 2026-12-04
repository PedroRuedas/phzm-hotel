/**
 * Telefone (WhatsApp) do hóspede: a recepção digita no jeito brasileiro, "(11) 98765-4321",
 * e o domínio guarda E.164, "+5511987654321". Número com "+" é tratado como internacional.
 */

/** Só dígitos e a pontuação que as pessoas usam ao digitar um telefone. */
const TYPED = /^\+?[\d\s().-]+$/;
const E164 = /^\+[1-9]\d{7,14}$/;
/** DDD (dois dígitos, sem zero) + fixo de 8 dígitos (2 a 5) ou celular de 9 (começa em 9). */
const BR_NATIONAL = /^[1-9][1-9](?:[2-5]\d{7}|9\d{8})$/;

/**
 * "(11) 98765-4321", "11987654321", "+55 11 98765-4321", "011 98765-4321" → "+5511987654321".
 * Vazio, sem DDD ou fora do formato → `null` (quem chama decide se é erro).
 */
export function normalizeBrPhone(input: string): string | null {
  const raw = input.trim();
  if (!raw || !TYPED.test(raw)) return null;
  const digits = raw.replace(/\D/g, '');
  if (raw.startsWith('+')) {
    const e164 = `+${digits}`;
    if (!E164.test(e164)) return null;
    // +55 também precisa ser um número brasileiro válido.
    if (digits.startsWith('55') && !BR_NATIONAL.test(digits.slice(2))) return null;
    return e164;
  }
  let national = digits;
  if (national.length >= 12 && national.startsWith('55')) national = national.slice(2);
  else if (national.startsWith('0')) national = national.slice(1);
  return BR_NATIONAL.test(national) ? `+55${national}` : null;
}

/** "+5511987654321" → "(11) 98765-4321"; outros países ficam em E.164. */
export function formatPhone(e164: string): string {
  if (!e164.startsWith('+55')) return e164;
  const national = e164.slice(3);
  if (!BR_NATIONAL.test(national)) return e164;
  const ddd = national.slice(0, 2);
  const number = national.slice(2);
  const split = number.length - 4;
  return `(${ddd}) ${number.slice(0, split)}-${number.slice(split)}`;
}
