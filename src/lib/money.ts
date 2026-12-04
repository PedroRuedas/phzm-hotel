/**
 * Dinheiro na interface: o dono digita reais ("R$ 1.234,56") e o domínio guarda centavos
 * inteiros. Tudo em aritmética de string e inteiros: nunca multiplica um float por 100.
 */

export class InvalidMoneyError extends RangeError {
  constructor(message = 'Informe um valor em reais, como 250,00.') {
    super(message);
    this.name = 'InvalidMoneyError';
  }
}

/** Teto do `Int` do Postgres, em centavos (≈ R$ 21 milhões). */
const MAX_CENTS = 2_147_483_647;

/** Sem milhar: "1234,56". Com milhar: grupos de 3 depois do primeiro, "1.234.567,8". */
const PLAIN = /^(\d+)(?:,(\d{1,2}))?$/;
const GROUPED = /^(\d{1,3}(?:\.\d{3})+)(?:,(\d{1,2}))?$/;

/**
 * Converte reais digitados em centavos. Aceita "250", "250,5", "1.234,56", "R$ 250,00" e
 * espaços em volta. Recusa vazio, negativo, mais de 2 casas e separador de milhar torto.
 */
export function parseBRL(input: string): number {
  const s = input
    .trim()
    .replace(/^R\$[\s ]*/, '')
    .trim();
  const match = PLAIN.exec(s) ?? GROUPED.exec(s);
  if (!match) throw new InvalidMoneyError();
  const reais = (match[1] ?? '').replaceAll('.', '');
  const fraction = (match[2] ?? '').padEnd(2, '0');
  // Só dígitos: concatenar reais e centavos dá o número de centavos sem conta de float.
  const digits = `${reais}${fraction}`.replace(/^0+(?=\d)/, '');
  if (digits.length > String(MAX_CENTS).length) throw new InvalidMoneyError('Valor alto demais.');
  const cents = Number(digits);
  if (!Number.isSafeInteger(cents) || cents > MAX_CENTS) {
    throw new InvalidMoneyError('Valor alto demais.');
  }
  return cents;
}

/** "1.234,56" a partir de 123456 (sem símbolo; para preencher um campo). */
export function centsToInput(cents: number): string {
  if (!Number.isInteger(cents)) throw new RangeError(`centavos não inteiros: ${cents}`);
  const abs = Math.abs(cents);
  const reais = Math.floor(abs / 100)
    .toString()
    .replace(/\B(?=(\d{3})+(?!\d))/g, '.');
  const fraction = String(abs % 100).padStart(2, '0');
  return `${cents < 0 ? '-' : ''}${reais},${fraction}`;
}

/** "R$ 1.234,56" (espaço não separável, como o Intl do pt-BR). */
export function formatBRL(cents: number): string {
  const text = centsToInput(Math.abs(cents));
  return `${cents < 0 ? '-' : ''}R$ ${text}`;
}

/** Só os reais, sem centavos quando zerados: "320" ou "320,50" (células estreitas). */
export function formatBRLCompact(cents: number): string {
  const text = centsToInput(cents);
  return text.endsWith(',00') ? text.slice(0, -3) : text;
}
