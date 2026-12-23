/**
 * Regras puras da ficha do hóspede (formato FNRH): o formato de cada campo (`fichaSchemaFor`), o
 * que falta para a ficha ficar completa (`fichaStatus`) e o que falta para ir ao governo
 * (`fnrhReady`). Sem nada de servidor: a recepção (via `ficha.ts`) e o pré-check-in público usam
 * as mesmas regras, com os domínios oficiais que o servidor carrega (`loadFnrhDomains`).
 *
 * Obrigatórios para a ficha completa: nome, nacionalidade (país), data de nascimento, gênero,
 * documento (CPF para brasileiro; CPF ou tipo e número para estrangeiro), telefone ou e-mail,
 * país de residência, endereço com cidade IBGE para quem mora no Brasil, responsável para menor
 * de 18 anos no check-in (que dispensa o documento próprio), motivo da viagem e meio de
 * transporte. Brasileiro é quem tem `nationalityCountry = 'BR'` (a v2 não tem tipo de
 * nacionalidade); nacionalidade em branco nunca conta como estrangeiro.
 *
 * Código gravado que não é mais uma opção ativa do governo conta como faltante (`stale`): o
 * select aparece vazio com `STALE_OPTION`.
 */
import { z } from 'zod';

import { fromDbDate, parseLocalDate, type LocalDate } from '@/lib/dates';
import { isValidCpf, normalizeCpf } from '@/modules/payments/cpf';

import {
  COUNTRY_CODES,
  UFS,
  documentTypeOptions,
  type DomainOption,
  type FnrhDomains,
} from './fnrh-domains';

/**
 * Campo opcional do formulário: ausente, null ou só espaços viram null; o resto passa
 * (já sem espaços nas pontas) por `inner`. A entrada é `string | null | undefined`.
 */
function optional<T extends z.ZodType<unknown, string>>(inner: T) {
  return z
    .string()
    .nullish()
    .transform((v) => (v && v.trim() ? v.trim() : null))
    .pipe(inner.nullable());
}

function text(max: number) {
  return optional(z.string().max(max));
}

function code(values: readonly string[]) {
  return optional(z.enum(values as [string, ...string[]]));
}

export const STALE_OPTION =
  'A opção anterior não existe mais na ficha do governo. Escolha de novo.';

export const GOV_DOCUMENT_REQUIRED = 'Para o governo, informe CPF ou passaporte.';

/**
 * Código de um domínio oficial: só as opções ativas passam. Código que o governo desativou é
 * recusado com `STALE_OPTION`; código desconhecido, como qualquer valor fora da lista.
 */
export function domainCode(options: readonly DomainOption[]) {
  const active = new Set(options.filter((o) => o.active).map((o) => o.code));
  const inactive = new Set(options.filter((o) => !o.active).map((o) => o.code));
  return optional(
    z.string().superRefine((value, ctx) => {
      if (active.has(value)) return;
      ctx.addIssue({
        code: 'custom',
        message: inactive.has(value) ? STALE_OPTION : 'Escolha uma opção da lista.',
      });
    }),
  );
}

/** Os campos da ficha que guardam código de domínio oficial. */
const CODE_FIELDS = ['gender', 'documentType', 'travelReason', 'transportMode'] as const;
type CodeField = (typeof CODE_FIELDS)[number];

function codeOptions(domains: FnrhDomains): Record<CodeField, DomainOption[]> {
  return {
    gender: domains['pessoas/generos'],
    documentType: documentTypeOptions(domains),
    travelReason: domains['fnrh/motivos_viagem'],
    transportMode: domains['fnrh/meios_transporte'],
  };
}

function isActive(options: readonly DomainOption[], value: string | null): value is string {
  return value !== null && options.some((o) => o.active && o.code === value);
}

const DATE = /^\d{4}-\d{2}-\d{2}$/;
const MIN_BIRTH = '1900-01-01';

/**
 * Data de nascimento 'YYYY-MM-DD' que existe, a partir de 1900. Depois do check-in é recusada
 * por quem sabe a data da chegada (`birthAfterCheckIn`), sem relógio aqui.
 */
const birthDate = optional(
  z
    .string()
    .regex(DATE)
    .refine(
      (s) => {
        try {
          parseLocalDate(s);
          return s >= MIN_BIRTH;
        } catch {
          return false;
        }
      },
      { message: 'Data de nascimento inválida.' },
    ),
);

export const BIRTH_AFTER_CHECK_IN = 'A data de nascimento é depois da chegada. Confira.';

/** Tipo de documento trocado sem o número novo (o serviço recusa no campo do número). */
export const NEW_DOCUMENT_NUMBER = 'Informe o número do novo documento.';

/** Nascido depois da chegada: engano de digitação. */
export function birthAfterCheckIn(birth: string | null | undefined, checkIn: LocalDate): boolean {
  return Boolean(birth && birth > checkIn);
}

/** O formato de cada campo da ficha, com as opções oficiais em `domains`. */
export function fichaSchemaFor(domains: FnrhDomains) {
  const codes = codeOptions(domains);
  return z.object({
    name: z.string().trim().min(1).max(120),
    socialName: text(120),
    /** E.164; a action converte o jeito brasileiro de digitar. */
    phone: optional(z.string().regex(/^\+[1-9]\d{7,14}$/)),
    email: optional(z.email().max(254)),
    /** Brasileiro é `BR`: decide se o CPF é obrigatório. */
    nationalityCountry: code(COUNTRY_CODES),
    residenceCountry: code(COUNTRY_CODES),
    gender: domainCode(codes.gender),
    birthDate,
    /** CPF em claro (só dígitos depois do parse). Ausente: o serviço mantém o já gravado. */
    cpf: optional(
      z.string().refine(isValidCpf, { message: 'CPF inválido.' }).transform(normalizeCpf),
    ),
    documentType: domainCode(codes.documentType),
    /** Ausente: o serviço mantém o já gravado. */
    documentNumber: text(40),
    /** CEP com ou sem hífen; grava só os 8 dígitos. */
    zipCode: optional(
      z
        .string()
        .regex(/^\d{5}-?\d{3}$/)
        .transform((s) => s.replace('-', '')),
    ),
    street: text(120),
    number: text(20),
    complement: text(60),
    district: text(80),
    /** Código IBGE do município, 7 dígitos. */
    cityCode: optional(z.string().regex(/^\d{7}$/)),
    cityName: text(80),
    state: code(UFS),
    /** Ausente: o serviço mantém o já gravado. */
    guardianDocument: text(40),
    travelReason: domainCode(codes.travelReason),
    transportMode: domainCode(codes.transportMode),
  });
}

export type FichaSchema = ReturnType<typeof fichaSchemaFor>;
export type FichaInput = z.input<FichaSchema>;
export type FichaData = z.output<FichaSchema>;

/** O que a regra de completude lê do hóspede (a linha do banco serve como está). */
export interface FichaGuest {
  name: string;
  phone: string | null;
  email: string | null;
  nationalityCountry: string | null;
  residenceCountry: string | null;
  gender: string | null;
  birthDate: Date | null;
  cpfEnc: string | null;
  documentType: string | null;
  documentNumberEnc: string | null;
  zipCode: string | null;
  street: string | null;
  number: string | null;
  district: string | null;
  cityCode: string | null;
  guardianDocumentEnc: string | null;
  /** Responsável que também é hóspede da reserva (acompanhantes, Task 6). */
  guardianGuestId?: string | null;
}

export interface FichaReservation {
  travelReason: string | null;
  transportMode: string | null;
}

export interface FichaStatus {
  complete: boolean;
  /** Rótulos em pt-BR dos dados que faltam, na ordem do formulário. */
  missing: string[];
  /** Campos do formulário com código que não é mais opção do governo (`STALE_OPTION`). */
  stale: CodeField[];
}

/** Fatos neutros (de onde vieram não importa): linha do banco ou formulário enviado. */
interface Facts {
  name: string | null;
  contact: boolean;
  nationalityCountry: string | null;
  residenceCountry: string | null;
  gender: string | null;
  birthDate: string | null;
  cpf: boolean;
  documentType: string | null;
  documentNumber: boolean;
  zipCode: string | null;
  street: string | null;
  number: string | null;
  district: string | null;
  cityCode: string | null;
  /** Documento do responsável digitado ou responsável hóspede da reserva. */
  guardian: boolean;
  travelReason: string | null;
  transportMode: string | null;
}

/** Menor de 18 anos na data do check-in. */
export function isMinorOn(birth: string, checkIn: LocalDate): boolean {
  const adultFrom = `${String(Number(birth.slice(0, 4)) + 18).padStart(4, '0')}${birth.slice(4)}`;
  return checkIn < adultFrom;
}

/** O que falta, como `[campo do formulário, rótulo]`. Códigos já filtrados pelas opções ativas. */
function missingOf(f: Facts, checkIn: LocalDate): Array<[keyof FichaInput, string]> {
  const out: Array<[keyof FichaInput, string]> = [];
  const minor = Boolean(f.birthDate && isMinorOn(f.birthDate, checkIn));
  if (!f.name) out.push(['name', 'Nome']);
  if (!f.nationalityCountry) out.push(['nationalityCountry', 'Nacionalidade']);
  if (!f.birthDate) out.push(['birthDate', 'Data de nascimento']);
  if (!f.gender) out.push(['gender', 'Gênero']);
  // Menor vai com o documento do responsável (§5.4.4): o próprio não é exigido.
  if (!minor) {
    if (f.nationalityCountry === 'BR') {
      if (!f.cpf) out.push(['cpf', 'CPF']);
    } else if (!f.cpf && !(f.documentType && f.documentNumber)) {
      // Estrangeiro (ou nacionalidade ainda em branco): CPF ou tipo e número de um documento.
      out.push([f.documentType ? 'documentNumber' : 'documentType', 'Documento']);
    }
  }
  if (!f.contact) out.push(['phone', 'Telefone ou e-mail']);
  if (!f.residenceCountry) out.push(['residenceCountry', 'País de residência']);
  if (f.residenceCountry === 'BR') {
    if (!f.zipCode) out.push(['zipCode', 'CEP']);
    if (!f.street) out.push(['street', 'Rua']);
    if (!f.number) out.push(['number', 'Número']);
    if (!f.district) out.push(['district', 'Bairro']);
    if (!f.cityCode) out.push(['cityCode', 'Cidade']);
  }
  if (minor && !f.guardian) out.push(['guardianDocument', 'Documento do responsável']);
  if (!f.travelReason) out.push(['travelReason', 'Motivo da viagem']);
  if (!f.transportMode) out.push(['transportMode', 'Meio de transporte']);
  return out;
}

/** Os códigos gravados, cada um trocado por null quando não é mais opção ativa. */
function liveCodes(
  values: Record<CodeField, string | null>,
  domains: FnrhDomains,
): { codes: Record<CodeField, string | null>; stale: CodeField[] } {
  const options = codeOptions(domains);
  const codes = { ...values };
  const stale: CodeField[] = [];
  for (const field of CODE_FIELDS) {
    const value = values[field];
    if (value !== null && !isActive(options[field], value)) {
      codes[field] = null;
      stale.push(field);
    }
  }
  return { codes, stale };
}

/**
 * Quais dados obrigatórios faltam na ficha do hóspede desta reserva. `checkInDate` é a chegada
 * (decide se o hóspede é menor). Código que o governo não aceita mais conta como faltante.
 * Avisa; nunca bloqueia o check-in.
 */
export function fichaStatus(
  guest: FichaGuest,
  reservation: FichaReservation,
  checkInDate: LocalDate,
  domains: FnrhDomains,
): FichaStatus {
  const { codes, stale } = liveCodes(
    {
      gender: guest.gender,
      documentType: guest.documentType,
      travelReason: reservation.travelReason,
      transportMode: reservation.transportMode,
    },
    domains,
  );
  const missing = missingOf(
    {
      name: guest.name.trim() || null,
      contact: Boolean(guest.phone || guest.email),
      nationalityCountry: guest.nationalityCountry,
      residenceCountry: guest.residenceCountry,
      gender: codes.gender,
      birthDate: guest.birthDate ? fromDbDate(guest.birthDate) : null,
      cpf: Boolean(guest.cpfEnc),
      documentType: codes.documentType,
      documentNumber: Boolean(guest.documentNumberEnc),
      zipCode: guest.zipCode,
      street: guest.street,
      number: guest.number,
      district: guest.district,
      cityCode: guest.cityCode,
      guardian: Boolean(guest.guardianDocumentEnc || guest.guardianGuestId),
      travelReason: codes.travelReason,
      transportMode: codes.transportMode,
    },
    checkInDate,
  ).map(([, label]) => label);
  return { complete: missing.length === 0, missing, stale };
}

/** Os documentos de quem responde pelo menor, quando ele também é hóspede da reserva. */
export interface GuardianDocuments {
  cpfEnc: string | null;
  documentType: string | null;
  documentNumberEnc: string | null;
}

/** CPF gravado, ou passaporte (tipo ativo do governo) com número. */
function hasGovDocument(d: GuardianDocuments, domains: FnrhDomains): boolean {
  if (d.cpfEnc) return true;
  return (
    d.documentType === 'PASSAPORTE' &&
    isActive(domains['pessoas/tipos_documento'], 'PASSAPORTE') &&
    Boolean(d.documentNumberEnc)
  );
}

/**
 * Se a ficha pode ir à FNRH (§5.3.3): completa e com documento que o governo aceita (CPF ou
 * passaporte). Menor sem nenhum dos dois vai com o documento do responsável: o digitado
 * (`guardianDocumentEnc`; `guardianDocumentFor` decide o tipo) ou o do hóspede responsável
 * (`guardianGuestId`, cujos documentos o chamador passa em `guardian`).
 */
export function fnrhReady(
  guest: FichaGuest & { guardianGuestId?: string | null },
  reservation: FichaReservation,
  domains: FnrhDomains,
  checkInDate: LocalDate,
  guardian: GuardianDocuments | null = null,
): { ready: boolean; reasons: string[] } {
  const reasons = [...fichaStatus(guest, reservation, checkInDate, domains).missing];
  if (!hasGovDocument(guest, domains)) {
    const birth = guest.birthDate ? fromDbDate(guest.birthDate) : null;
    const minor = Boolean(birth && isMinorOn(birth, checkInDate));
    if (minor) {
      const guardianOk =
        Boolean(guest.guardianDocumentEnc) ||
        Boolean(guest.guardianGuestId && guardian && hasGovDocument(guardian, domains));
      if (!guardianOk && !reasons.includes('Documento do responsável')) {
        reasons.push('Documento do responsável');
      }
    } else if (!reasons.includes('CPF') && !reasons.includes('Documento')) {
      reasons.push(GOV_DOCUMENT_REQUIRED);
    }
  }
  return { ready: reasons.length === 0, reasons };
}

/**
 * `fichaSchemaFor` que também exige a ficha completa (pré-check-in: o hóspede envia tudo de uma
 * vez). Cada dado faltando vira um erro no campo correspondente, com o rótulo em pt-BR.
 * `guardianGuest`: o menor tem como responsável outro hóspede do mesmo envio (Fase 5B), então
 * o documento do responsável digitado não é exigido.
 */
export function completeFichaSchemaFor(
  domains: FnrhDomains,
  checkInDate: LocalDate,
  { guardianGuest = false }: { guardianGuest?: boolean } = {},
) {
  return fichaSchemaFor(domains).superRefine((d, ctx) => {
    const missing = missingOf(
      {
        name: d.name,
        contact: Boolean(d.phone || d.email),
        nationalityCountry: d.nationalityCountry ?? null,
        residenceCountry: d.residenceCountry ?? null,
        gender: d.gender ?? null,
        birthDate: d.birthDate ?? null,
        cpf: Boolean(d.cpf),
        documentType: d.documentType ?? null,
        documentNumber: Boolean(d.documentNumber),
        zipCode: d.zipCode ?? null,
        street: d.street ?? null,
        number: d.number ?? null,
        district: d.district ?? null,
        cityCode: d.cityCode ?? null,
        guardian: Boolean(d.guardianDocument) || guardianGuest,
        travelReason: d.travelReason ?? null,
        transportMode: d.transportMode ?? null,
      },
      checkInDate,
    );
    for (const [field, label] of missing) {
      ctx.addIssue({ code: 'custom', path: [field], message: `Preencha: ${label}.` });
    }
    if (birthAfterCheckIn(d.birthDate, checkInDate)) {
      ctx.addIssue({ code: 'custom', path: ['birthDate'], message: BIRTH_AFTER_CHECK_IN });
    }
  });
}
