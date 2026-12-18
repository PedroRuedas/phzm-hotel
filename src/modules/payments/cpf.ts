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

function cnpjDigit(digits: string, length: number): number {
  // Pesos 5..2 e 9..2 (primeiro dígito) ou 6..2 e 9..2 (segundo), da direita para a esquerda.
  let sum = 0;
  let weight = 2;
  for (let i = length - 1; i >= 0; i--) {
    sum += Number(digits[i]) * weight;
    weight = weight === 9 ? 2 : weight + 1;
  }
  const rest = sum % 11;
  return rest < 2 ? 0 : 11 - rest;
}

/** CNPJ com 14 dígitos, não repetidos, e os dois dígitos verificadores corretos. */
export function isValidCnpj(raw: string): boolean {
  if (/[^\d./\-\s]/.test(raw)) return false;
  const d = raw.replace(/\D/g, '');
  if (d.length !== 14 || /^(\d)\1{13}$/.test(d)) return false;
  return cnpjDigit(d, 12) === Number(d[12]) && cnpjDigit(d, 13) === Number(d[13]);
}

/**
 * CPF (11 dígitos) ou CNPJ (14), com os dígitos verificadores conferidos. Devolve o tipo e só
 * os dígitos, ou `null` para qualquer outra entrada.
 */
export function parseTaxDocument(raw: string): { type: 'CPF' | 'CNPJ'; digits: string } | null {
  const digits = raw.replace(/\D/g, '');
  if (digits.length === 11 && isValidCpf(raw)) return { type: 'CPF', digits };
  if (digits.length === 14 && isValidCnpj(raw)) return { type: 'CNPJ', digits };
  return null;
}
