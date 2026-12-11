/** Só os dígitos (sem máscara nem espaços). Não valida: chame `isValidCpf` antes de confiar no resultado. */
export function normalizeCpf(raw: string): string {
  return raw.replace(/\D/g, '');
}

function checkDigit(digits: string, length: number): number {
  let sum = 0;
  for (let i = 0; i < length; i++) sum += Number(digits[i]) * (length + 1 - i);
  const rest = (sum * 10) % 11;
  return rest === 10 ? 0 : rest;
}

/** CPF com 11 dígitos, não repetidos, e os dois dígitos verificadores corretos. */
export function isValidCpf(raw: string): boolean {
  if (/[^\d.\-\s]/.test(raw)) return false;
  const d = normalizeCpf(raw);
  if (d.length !== 11 || /^(\d)\1{10}$/.test(d)) return false;
  return checkDigit(d, 9) === Number(d[9]) && checkDigit(d, 10) === Number(d[10]);
}

/**
 * `52998224725` vira `***.982.247-**`: o CPF nunca aparece inteiro na tela. Espera 11 dígitos já
 * validados (`isValidCpf` + `normalizeCpf`); com outra entrada o resultado não faz sentido.
 */
export function maskCpf(digits: string): string {
  return `***.${digits.slice(3, 6)}.${digits.slice(6, 9)}-**`;
}
