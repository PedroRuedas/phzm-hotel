/**
 * Domínios da ficha do hóspede no formato da FNRH Digital (API v2.1, spec Fase 5B §5.4).
 *
 * Os códigos oficiais vêm da tabela global `fnrh_domain` (semeada na migração com o manual v2.1 e
 * atualizada pelo job `fnrh.domains-refresh`, que nunca apaga: o código que sumiu fica
 * `active = false`). O servidor lê com `loadFnrhDomains` e passa as opções aos formulários por
 * props. Os rótulos em português vêm de `LOCAL_LABELS`; o label do governo é o fallback.
 *
 * Este arquivo é importado pelo formulário no cliente: fora `loadFnrhDomains` (que só recebe a
 * transação de quem chama), tudo aqui é dado puro.
 */
import type { TenantTx } from '@/server/db/tenant';

export const FNRH_DOMAINS_VERSION = '2026-03-09';

export interface DomainOption {
  code: string;
  label: string;
  /** Falso quando o governo tirou o código da lista: fica para ler fichas antigas, não para escolher. */
  active: boolean;
}

export const FNRH_DOMAIN_NAMES = [
  'pessoas/generos',
  'fnrh/motivos_viagem',
  'fnrh/meios_transporte',
  'pessoas/tipos_documento',
  'pessoas/racas',
  'pessoas/opcao_deficiencia',
  'pessoas/tipos_deficiencia',
  'hospedes/situacoes',
  'reservas/situacoes',
] as const;

export type FnrhDomainName = (typeof FNRH_DOMAIN_NAMES)[number];

export type FnrhDomains = Record<FnrhDomainName, DomainOption[]>;

/**
 * Rótulos em pt-BR dos códigos oficiais, na ordem em que aparecem nos selects. Código que o
 * governo criar depois aparece no fim, com o label dele.
 */
export const LOCAL_LABELS: Record<FnrhDomainName, Record<string, string>> = {
  'pessoas/generos': {
    MULHER: 'Mulher',
    HOMEM: 'Homem',
    OUTRO: 'Outro',
    NAOINFORMADO: 'Prefere não informar',
  },
  'fnrh/motivos_viagem': {
    LAZER_FERIAS: 'Lazer ou férias',
    NEGOCIOS: 'Negócios ou trabalho',
    CONGRESSO_FEIRA: 'Congresso, feira ou evento',
    PARENTES_AMIGOS: 'Visita a parentes ou amigos',
    ESTUDOS_CURSOS: 'Estudos ou cursos',
    SAUDE: 'Saúde',
    RELIGIAO: 'Religião',
    COMPRAS: 'Compras',
  },
  'fnrh/meios_transporte': {
    AUTOMOVEL: 'Carro',
    AVIAO: 'Avião',
    ONIBUS: 'Ônibus',
    MOTO: 'Moto',
    NAVIO_BARCO: 'Navio ou barco',
    TREM: 'Trem',
    BICICLETA: 'Bicicleta',
    PE: 'A pé',
  },
  'pessoas/tipos_documento': {
    CPF: 'CPF',
    PASSAPORTE: 'Passaporte',
  },
  'pessoas/racas': {
    AMARELA: 'Amarela',
    BRANCA: 'Branca',
    INDIGENA: 'Indígena',
    PARDA: 'Parda',
    PRETA: 'Preta',
    NAOINFORMAR: 'Prefere não informar',
  },
  'pessoas/opcao_deficiencia': {
    SIM: 'Sim',
    NAO: 'Não',
    NAOINFORMAR: 'Prefere não informar',
  },
  'pessoas/tipos_deficiencia': {
    FISICA: 'Física',
    AUDITIVA_SURDEZ: 'Auditiva ou surdez',
    VISUAL: 'Visual',
    INTELECTUAL: 'Intelectual',
    MULTIPLA: 'Múltipla',
  },
  'hospedes/situacoes': {
    PRECHECKIN_NAOVINCULADO: 'Pré-check-in sem vínculo',
    PRECHECKIN_PENDENTE: 'Pré-check-in pendente',
    PRECHECKIN_REALIZADO: 'Pré-check-in feito',
    CHECKIN_REALIZADO: 'Check-in feito',
    CHECKOUT_REALIZADO: 'Check-out feito',
    NOSHOW: 'Não compareceu',
    CANCELADO: 'Cancelado',
  },
  'reservas/situacoes': {
    CRIADA: 'Criada',
    EM_ANDAMENTO: 'Em andamento',
    CONCLUIDA: 'Concluída',
    NOSHOW: 'Não compareceu',
    CANCELADA: 'Cancelada',
  },
};

/**
 * Documentos aceitos só para o registro local (a API do governo aceita só CPF e passaporte,
 * §5.4.2). O CPF fica sempre em `guest.cpf_enc`, nunca no tipo de documento.
 */
export const DOCUMENT_TYPES_LOCAL = [
  { code: 'RG', label: 'RG (carteira de identidade)', active: true },
  { code: 'CNH', label: 'CNH (carteira de motorista)', active: true },
  { code: 'RNM', label: 'RNM (registro de migrante)', active: true },
  { code: 'DNI', label: 'Documento de identidade estrangeiro', active: true },
  { code: 'CERTIDAO_NASCIMENTO', label: 'Certidão de nascimento', active: true },
] as const satisfies readonly DomainOption[];

/**
 * As opções do campo "Documento": os tipos do governo menos o CPF (que tem campo próprio) e os
 * locais. Códigos inativos do governo vêm junto, com `active: false`.
 */
export function documentTypeOptions(domains: FnrhDomains): DomainOption[] {
  return [
    ...domains['pessoas/tipos_documento'].filter((o) => o.code !== 'CPF'),
    ...DOCUMENT_TYPES_LOCAL,
  ];
}

/** Só as opções que ainda valem (o que o select oferece). */
export function activeOptions(options: readonly DomainOption[]): DomainOption[] {
  return options.filter((o) => o.active);
}

/** Linhas de `fnrh_domain` → domínios, com o rótulo local e a ordem do mapa local. */
export function buildFnrhDomains(
  rows: readonly { domain: string; code: string; label: string; active: boolean }[],
): FnrhDomains {
  const out = Object.fromEntries(FNRH_DOMAIN_NAMES.map((n) => [n, []])) as unknown as FnrhDomains;
  for (const row of rows) {
    if (!(FNRH_DOMAIN_NAMES as readonly string[]).includes(row.domain)) continue;
    const name = row.domain as FnrhDomainName;
    out[name].push({
      code: row.code,
      label: LOCAL_LABELS[name][row.code] ?? row.label,
      active: row.active,
    });
  }
  for (const name of FNRH_DOMAIN_NAMES) {
    const order = Object.keys(LOCAL_LABELS[name]);
    const rank = (code: string) => {
      const i = order.indexOf(code);
      return i === -1 ? order.length : i;
    };
    out[name].sort(
      (a, b) => rank(a.code) - rank(b.code) || a.label.localeCompare(b.label, 'pt-BR'),
    );
  }
  return out;
}

/** Os domínios oficiais em cache (servidor; o app só lê `fnrh_domain`). */
export async function loadFnrhDomains(tx: TenantTx): Promise<FnrhDomains> {
  const rows = await tx.fnrhDomain.findMany({
    select: { domain: true, code: true, label: true, active: true },
  });
  return buildFnrhDomains(rows);
}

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
    .map((code) => ({ code, label: countryName(code), active: true }))
    .sort((a, b) => a.label.localeCompare(b.label, 'pt-BR'));
  return [{ code: 'BR', label: countryName('BR'), active: true }, ...others];
}

export function codesOf(options: readonly DomainOption[]): [string, ...string[]] {
  return options.map((o) => o.code) as [string, ...string[]];
}

export function labelOf(options: readonly DomainOption[], code: string | null): string | null {
  if (!code) return null;
  return options.find((o) => o.code === code)?.label ?? code;
}
