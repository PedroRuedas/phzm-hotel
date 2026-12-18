/**
 * Regras puras da ficha do hóspede (formato FNRH): o formato de cada campo (`fichaSchema`) e o
 * que falta para a ficha ficar completa (`fichaStatus`). Sem nada de servidor: a recepção (via
 * `ficha.ts`) e o pré-check-in público usam as mesmas regras. Cifrar documentos é do serviço.
 *
 * Obrigatórios para a ficha completa: nome, nacionalidade, data de nascimento, gênero, documento
 * (CPF para brasileiro; tipo e número para estrangeiro, mais o país), telefone ou e-mail, país de
 * residência, endereço com cidade IBGE para quem mora no Brasil, documento do responsável para
 * menor de 18 anos no check-in, motivo da viagem e meio de transporte.
 */
import { z } from 'zod';

import { fromDbDate, parseLocalDate, type LocalDate } from '@/lib/dates';
import { isValidCpf, normalizeCpf } from '@/modules/payments/cpf';

import {
  COUNTRY_CODES,
  DOCUMENT_TYPES,
  GENDERS,
  NATIONALITY_TYPES,
  TRANSPORT_MODES,
  TRAVEL_REASONS,
  UFS,
  codesOf,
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

export const fichaSchema = z.object({
  name: z.string().trim().min(1).max(120),
  socialName: text(120),
  /** E.164; a action converte o jeito brasileiro de digitar. */
  phone: optional(z.string().regex(/^\+[1-9]\d{7,14}$/)),
  email: optional(z.email().max(254)),
  nationalityType: code(codesOf(NATIONALITY_TYPES)),
  nationalityCountry: code(COUNTRY_CODES),
  residenceCountry: code(COUNTRY_CODES),
  gender: code(codesOf(GENDERS)),
  birthDate,
  /** CPF em claro (só dígitos depois do parse). Ausente: o serviço mantém o já gravado. */
  cpf: optional(
    z.string().refine(isValidCpf, { message: 'CPF inválido.' }).transform(normalizeCpf),
  ),
  documentType: code(codesOf(DOCUMENT_TYPES)),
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
  travelReason: code(codesOf(TRAVEL_REASONS)),
  transportMode: code(codesOf(TRANSPORT_MODES)),
});

export type FichaInput = z.input<typeof fichaSchema>;
export type FichaData = z.output<typeof fichaSchema>;

/** O que a regra de completude lê do hóspede (a linha do banco serve como está). */
export interface FichaGuest {
  name: string;
  phone: string | null;
  email: string | null;
  nationalityType: string | null;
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
}

export interface FichaReservation {
  travelReason: string | null;
  transportMode: string | null;
}

export interface FichaStatus {
  complete: boolean;
  /** Rótulos em pt-BR dos dados que faltam, na ordem do formulário. */
  missing: string[];
}

/** Fatos neutros (de onde vieram não importa): linha do banco ou formulário enviado. */
interface Facts {
  name: string | null;
  contact: boolean;
  nationalityType: string | null;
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
  guardianDocument: boolean;
  travelReason: string | null;
  transportMode: string | null;
}

/** Menor de 18 anos na data do check-in. */
export function isMinorOn(birth: string, checkIn: LocalDate): boolean {
  const adultFrom = `${String(Number(birth.slice(0, 4)) + 18).padStart(4, '0')}${birth.slice(4)}`;
  return checkIn < adultFrom;
}

/** O que falta, como `[campo do formulário, rótulo]`. */
function missingOf(f: Facts, checkIn: LocalDate): Array<[keyof FichaInput, string]> {
  const out: Array<[keyof FichaInput, string]> = [];
  if (!f.name) out.push(['name', 'Nome']);
  if (!f.nationalityType) out.push(['nationalityType', 'Nacionalidade']);
  if (f.nationalityType === 'ESTRANGEIRO' && !f.nationalityCountry) {
    out.push(['nationalityCountry', 'País de nacionalidade']);
  }
  if (!f.birthDate) out.push(['birthDate', 'Data de nascimento']);
  if (!f.gender) out.push(['gender', 'Gênero']);
  if (f.nationalityType === 'BRASILEIRO') {
    if (!f.cpf) out.push(['cpf', 'CPF']);
  } else if (!f.cpf && !(f.documentType && f.documentNumber)) {
    // Estrangeiro (ou nacionalidade ainda em branco): tipo e número de um documento.
    out.push([f.documentType ? 'documentNumber' : 'documentType', 'Documento']);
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
  if (f.birthDate && isMinorOn(f.birthDate, checkIn) && !f.guardianDocument) {
    out.push(['guardianDocument', 'Documento do responsável']);
  }
  if (!f.travelReason) out.push(['travelReason', 'Motivo da viagem']);
  if (!f.transportMode) out.push(['transportMode', 'Meio de transporte']);
  return out;
}

/**
 * Quais dados obrigatórios faltam na ficha do hóspede desta reserva. `checkInDate` é a chegada
 * (decide se o hóspede é menor). Avisa; nunca bloqueia o check-in.
 */
export function fichaStatus(
  guest: FichaGuest,
  reservation: FichaReservation,
  checkInDate: LocalDate,
): FichaStatus {
  const missing = missingOf(
    {
      name: guest.name.trim() || null,
      contact: Boolean(guest.phone || guest.email),
      nationalityType: guest.nationalityType,
      nationalityCountry: guest.nationalityCountry,
      residenceCountry: guest.residenceCountry,
      gender: guest.gender,
      birthDate: guest.birthDate ? fromDbDate(guest.birthDate) : null,
      cpf: Boolean(guest.cpfEnc),
      documentType: guest.documentType,
      documentNumber: Boolean(guest.documentNumberEnc),
      zipCode: guest.zipCode,
      street: guest.street,
      number: guest.number,
      district: guest.district,
      cityCode: guest.cityCode,
      guardianDocument: Boolean(guest.guardianDocumentEnc),
      travelReason: reservation.travelReason,
      transportMode: reservation.transportMode,
    },
    checkInDate,
  ).map(([, label]) => label);
  return { complete: missing.length === 0, missing };
}

/**
 * `fichaSchema` que também exige a ficha completa (pré-check-in: o hóspede envia tudo de uma
 * vez). Cada dado faltando vira um erro no campo correspondente, com o rótulo em pt-BR.
 */
export function completeFichaSchema(checkInDate: LocalDate) {
  return fichaSchema.superRefine((d, ctx) => {
    const missing = missingOf(
      {
        name: d.name,
        contact: Boolean(d.phone || d.email),
        nationalityType: d.nationalityType ?? null,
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
        guardianDocument: Boolean(d.guardianDocument),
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
