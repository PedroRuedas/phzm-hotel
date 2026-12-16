/**
 * Domínios da ficha do hóspede no formato da FNRH Digital (API v2, manual de 28/01/2026).
 *
 * ATENÇÃO: os códigos abaixo são estáveis e legíveis, escolhidos para a Fase 5A, e ainda não são
 * os códigos oficiais. Na Fase 5B eles são substituídos pelo cache dos endpoints `/dominios/*`
 * da API (spec geral, §11: "nunca codificados à mão"). Como o banco guarda o código como texto,
 * a troca é um mapeamento de dados, sem migração de esquema. `FNRH_DOMAINS_VERSION` identifica
 * esta lista.
 *
 * Só dados puros: este arquivo é importado pelo formulário no cliente.
 */
export const FNRH_DOMAINS_VERSION = '2026-01-28';

export interface DomainOption {
  code: string;
  label: string;
}

export const NATIONALITY_TYPES = [
  { code: 'BRASILEIRO', label: 'Brasileira' },
  { code: 'ESTRANGEIRO', label: 'Estrangeira' },
] as const satisfies readonly DomainOption[];

export const GENDERS = [
  { code: 'FEMININO', label: 'Feminino' },
  { code: 'MASCULINO', label: 'Masculino' },
  { code: 'NAO_BINARIO', label: 'Não binário' },
  { code: 'OUTRO', label: 'Outro' },
  { code: 'NAO_INFORMADO', label: 'Prefere não informar' },
] as const satisfies readonly DomainOption[];

/** Documento de identificação. O CPF fica sempre em `guest.cpf_enc`, nunca aqui. */
export const DOCUMENT_TYPES = [
  { code: 'PASSAPORTE', label: 'Passaporte' },
  { code: 'RG', label: 'RG (carteira de identidade)' },
  { code: 'CNH', label: 'CNH (carteira de motorista)' },
  { code: 'RNM', label: 'RNM (registro de migrante)' },
  { code: 'DNI', label: 'Documento de identidade estrangeiro' },
  { code: 'CERTIDAO_NASCIMENTO', label: 'Certidão de nascimento' },
] as const satisfies readonly DomainOption[];

export const TRAVEL_REASONS = [
  { code: 'LAZER', label: 'Lazer ou férias' },
  { code: 'NEGOCIOS', label: 'Negócios ou trabalho' },
  { code: 'EVENTO', label: 'Congresso, feira ou evento' },
  { code: 'PARENTES_AMIGOS', label: 'Visita a parentes ou amigos' },
  { code: 'ESTUDOS', label: 'Estudos ou cursos' },
  { code: 'SAUDE', label: 'Saúde' },
  { code: 'RELIGIAO', label: 'Religião' },
  { code: 'COMPRAS', label: 'Compras' },
  { code: 'OUTRO', label: 'Outro motivo' },
] as const satisfies readonly DomainOption[];

export const TRANSPORT_MODES = [
  { code: 'AUTOMOVEL', label: 'Carro' },
  { code: 'AVIAO', label: 'Avião' },
  { code: 'ONIBUS', label: 'Ônibus' },
  { code: 'MOTO', label: 'Moto' },
  { code: 'NAVIO_BARCO', label: 'Navio ou barco' },
  { code: 'TREM', label: 'Trem' },
  { code: 'OUTRO', label: 'Outro meio' },
] as const satisfies readonly DomainOption[];

export const UFS = [
  'AC', 'AL', 'AM', 'AP', 'BA', 'CE', 'DF', 'ES', 'GO', 'MA', 'MG', 'MS', 'MT', 'PA',
  'PB', 'PE', 'PI', 'PR', 'RJ', 'RN', 'RO', 'RR', 'RS', 'SC', 'SE', 'SP', 'TO',
] as const; // prettier-ignore

/** Países por sigla ISO 3166-1 alfa-2. O nome vem de `Intl.DisplayNames` (`countryName`). */
export const COUNTRY_CODES = [
  'AD', 'AE', 'AF', 'AG', 'AI', 'AL', 'AM', 'AO', 'AQ', 'AR', 'AS', 'AT', 'AU', 'AW', 'AX',
  'AZ', 'BA', 'BB', 'BD', 'BE', 'BF', 'BG', 'BH', 'BI', 'BJ', 'BL', 'BM', 'BN', 'BO', 'BQ',
  'BR', 'BS', 'BT', 'BV', 'BW', 'BY', 'BZ', 'CA', 'CC', 'CD', 'CF', 'CG', 'CH', 'CI', 'CK',
  'CL', 'CM', 'CN', 'CO', 'CR', 'CU', 'CV', 'CW', 'CX', 'CY', 'CZ', 'DE', 'DJ', 'DK', 'DM',
  'DO', 'DZ', 'EC', 'EE', 'EG', 'EH', 'ER', 'ES', 'ET', 'FI', 'FJ', 'FK', 'FM', 'FO', 'FR',
  'GA', 'GB', 'GD', 'GE', 'GF', 'GG', 'GH', 'GI', 'GL', 'GM', 'GN', 'GP', 'GQ', 'GR', 'GS',
  'GT', 'GU', 'GW', 'GY', 'HK', 'HM', 'HN', 'HR', 'HT', 'HU', 'ID', 'IE', 'IL', 'IM', 'IN',
  'IO', 'IQ', 'IR', 'IS', 'IT', 'JE', 'JM', 'JO', 'JP', 'KE', 'KG', 'KH', 'KI', 'KM', 'KN',
  'KP', 'KR', 'KW', 'KY', 'KZ', 'LA', 'LB', 'LC', 'LI', 'LK', 'LR', 'LS', 'LT', 'LU', 'LV',
  'LY', 'MA', 'MC', 'MD', 'ME', 'MF', 'MG', 'MH', 'MK', 'ML', 'MM', 'MN', 'MO', 'MP', 'MQ',
  'MR', 'MS', 'MT', 'MU', 'MV', 'MW', 'MX', 'MY', 'MZ', 'NA', 'NC', 'NE', 'NF', 'NG', 'NI',
  'NL', 'NO', 'NP', 'NR', 'NU', 'NZ', 'OM', 'PA', 'PE', 'PF', 'PG', 'PH', 'PK', 'PL', 'PM',
  'PN', 'PR', 'PS', 'PT', 'PW', 'PY', 'QA', 'RE', 'RO', 'RS', 'RU', 'RW', 'SA', 'SB', 'SC',
  'SD', 'SE', 'SG', 'SH', 'SI', 'SJ', 'SK', 'SL', 'SM', 'SN', 'SO', 'SR', 'SS', 'ST', 'SV',
  'SX', 'SY', 'SZ', 'TC', 'TD', 'TF', 'TG', 'TH', 'TJ', 'TK', 'TL', 'TM', 'TN', 'TO', 'TR',
  'TT', 'TV', 'TW', 'TZ', 'UA', 'UG', 'UM', 'US', 'UY', 'UZ', 'VA', 'VC', 'VE', 'VG', 'VI',
  'VN', 'VU', 'WF', 'WS', 'XK', 'YE', 'YT', 'ZA', 'ZM', 'ZW',
] as const; // prettier-ignore

const countryNames = new Intl.DisplayNames(['pt-BR'], { type: 'region', fallback: 'code' });

/** "BR" → "Brasil". */
export function countryName(code: string): string {
  return countryNames.of(code) ?? code;
}

/** Países em ordem alfabética do nome em português, Brasil primeiro (o caso comum). */
export function countryOptions(): DomainOption[] {
  const others = COUNTRY_CODES.filter((c) => c !== 'BR')
    .map((code) => ({ code, label: countryName(code) }))
    .sort((a, b) => a.label.localeCompare(b.label, 'pt-BR'));
  return [{ code: 'BR', label: countryName('BR') }, ...others];
}

export function codesOf(options: readonly DomainOption[]): [string, ...string[]] {
  return options.map((o) => o.code) as [string, ...string[]];
}

export function labelOf(options: readonly DomainOption[], code: string | null): string | null {
  if (!code) return null;
  return options.find((o) => o.code === code)?.label ?? code;
}
