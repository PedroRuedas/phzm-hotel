/**
 * Ficha do hóspede no formato da FNRH, pela recepção (`frontdesk.operate`). As regras puras
 * (formato e completude) ficam em `ficha-rules.ts` e são reexportadas aqui; este arquivo é do
 * servidor: lê e grava no banco e cifra documentos.
 *
 * - CPF, número do documento e documento do responsável são cifrados com `sealSecret` (como o
 *   `cpfEnc` da reserva direta) e nunca voltam inteiros para a tela: o formulário mostra só o
 *   final. Campo de documento em branco mantém o que já está gravado.
 * - O audit `guest.ficha_updated` leva só os nomes dos campos que mudaram, nunca valores.
 * - Ficha incompleta não bloqueia nada: `fichaStatus` só avisa.
 */
import { ZodError, z } from 'zod';

import { fromDbDate, parseLocalDate, toDbDate, type LocalDate } from '@/lib/dates';
import { recordAudit } from '@/modules/audit/audit';
import { maskCpf } from '@/modules/payments/cpf';
import { lockReservation } from '@/modules/reservations/shared';
import { NotFoundError } from '@/server/auth/errors';
import { requireMembership } from '@/server/auth/session';
import { withTenant, type TenantTx } from '@/server/db/tenant';
import { openSecret, sealSecret } from '@/server/security/secrets';

import {
  BIRTH_AFTER_CHECK_IN,
  birthAfterCheckIn,
  fichaSchemaFor,
  fichaStatus,
  NEW_DOCUMENT_NUMBER,
  type FichaData,
  type FichaStatus,
} from './ficha-rules';
import { loadFnrhDomains, type FnrhDomains } from './fnrh-domains';

export {
  completeFichaSchemaFor,
  fichaSchemaFor,
  fichaStatus,
  fnrhReady,
  type FichaData,
  type FichaGuest,
  type FichaInput,
  type FichaReservation,
  type FichaStatus,
} from './ficha-rules';

const CODE = /^[A-Z0-9]{6}$/;

/** Os dados do hóspede foram anonimizados (LGPD): a ficha não pode ser preenchida de novo. */
export class GuestAnonymizedError extends Error {
  constructor() {
    super('Os dados deste hóspede foram anonimizados e não podem ser editados.');
    this.name = 'GuestAnonymizedError';
  }
}

const GUEST_SELECT = {
  id: true,
  name: true,
  socialName: true,
  phone: true,
  email: true,
  nationalityType: true,
  nationalityCountry: true,
  residenceCountry: true,
  gender: true,
  birthDate: true,
  cpfEnc: true,
  documentType: true,
  documentNumberEnc: true,
  zipCode: true,
  street: true,
  number: true,
  complement: true,
  district: true,
  cityCode: true,
  cityName: true,
  state: true,
  guardianDocumentEnc: true,
  anonymizedAt: true,
} as const;

const RESERVATION_SELECT = {
  id: true,
  createdAt: true,
  travelReason: true,
  transportMode: true,
  guest: { select: GUEST_SELECT },
  stays: { orderBy: { checkIn: 'asc' }, take: 1, select: { checkIn: true } },
  preCheckins: { take: 1, select: { expiresAt: true, submittedAt: true } },
} as const;

async function loadReservation(
  tx: TenantTx,
  where: { tenantId: string; id: string } | { tenantId: string; code: string },
) {
  const r = await tx.reservation.findFirst({ where, select: RESERVATION_SELECT });
  if (!r) throw new NotFoundError();
  const first = r.stays[0];
  // Reserva sempre tem estadia; sem ela, a data de criação decide quem é menor.
  const checkIn = first ? fromDbDate(first.checkIn) : fromDbDate(r.createdAt);
  return { ...r, checkIn };
}

/** Os campos de texto simples do hóspede, com o nome do campo do formulário. */
const PLAIN_GUEST_FIELDS = [
  'name',
  'socialName',
  'phone',
  'email',
  'nationalityCountry',
  'residenceCountry',
  'gender',
  'documentType',
  'zipCode',
  'street',
  'number',
  'complement',
  'district',
  'cityCode',
  'cityName',
  'state',
] as const;

/** Documento cifrado: campo do formulário → coluna. */
const SEALED_FIELDS = [
  ['cpf', 'cpfEnc'],
  ['documentNumber', 'documentNumberEnc'],
  ['guardianDocument', 'guardianDocumentEnc'],
] as const;

/** "AB1234567" → "termina em 4567". Curto demais não mostra nada. */
function tail(sealed: string | null): string | null {
  if (!sealed) return null;
  try {
    const plain = openSecret(sealed);
    return plain.length > 4 ? `termina em ${plain.slice(-4)}` : 'cadastrado';
  } catch {
    return 'cadastrado';
  }
}

function maskedCpf(sealed: string | null): string | null {
  if (!sealed) return null;
  try {
    const digits = openSecret(sealed);
    return digits.length === 11 ? maskCpf(digits) : 'cadastrado';
  } catch {
    return 'cadastrado';
  }
}

/** Valores para o formulário: texto em claro, documentos só com o final. */
export interface FichaView {
  reservationId: string;
  checkIn: LocalDate;
  anonymized: boolean;
  values: Record<(typeof PLAIN_GUEST_FIELDS)[number], string> & {
    birthDate: string;
    travelReason: string;
    transportMode: string;
  };
  /** O que já está gravado de cada documento, mascarado (null: nada gravado). */
  documents: { cpf: string | null; documentNumber: string | null; guardianDocument: string | null };
  status: FichaStatus;
  /** O último link de pré-check-in emitido (o token não volta: só existe no link enviado). */
  precheckin: { expiresAt: Date; submittedAt: Date | null } | null;
  /** As opções oficiais da FNRH para os selects do formulário. */
  domains: FnrhDomains;
}

/** A ficha do hóspede da reserva `code`, para a tela da recepção. */
export async function getFicha(
  headers: Headers,
  tenantSlug: string,
  rawCode: string,
): Promise<FichaView> {
  // Leitura: o painel suspenso fica só para consulta (D4).
  const { tenantId } = await requireMembership(headers, tenantSlug, 'frontdesk.operate', {
    allowWhenSuspended: true,
  });
  const code = rawCode.trim().toUpperCase();
  if (!CODE.test(code)) throw new NotFoundError();
  return withTenant(tenantId, async (tx) => {
    const r = await loadReservation(tx, { tenantId, code });
    const domains = await loadFnrhDomains(tx);
    const g = r.guest;
    const status = fichaStatus(g, r, r.checkIn, domains);
    const values = Object.fromEntries(
      PLAIN_GUEST_FIELDS.map((field) => [field, g[field] ?? '']),
    ) as FichaView['values'];
    values.birthDate = g.birthDate ? fromDbDate(g.birthDate) : '';
    values.travelReason = r.travelReason ?? '';
    values.transportMode = r.transportMode ?? '';
    // Código que o governo não aceita mais: o select aparece vazio, com a dica (§5.4.3).
    for (const field of status.stale) values[field] = '';
    return {
      reservationId: r.id,
      checkIn: r.checkIn,
      anonymized: g.anonymizedAt !== null,
      values,
      documents: {
        cpf: maskedCpf(g.cpfEnc),
        documentNumber: tail(g.documentNumberEnc),
        guardianDocument: tail(g.guardianDocumentEnc),
      },
      status,
      precheckin: r.preCheckins[0] ?? null,
      domains,
    };
  });
}

const saveInput = z.object({ reservationId: z.uuid(), data: z.record(z.string(), z.unknown()) });

export interface SaveFichaInput {
  reservationId: string;
  /** Validado no serviço com as opções oficiais em vigor (`fichaSchemaFor`). */
  data: Record<string, unknown>;
}

function sameSecret(sealed: string | null, plain: string): boolean {
  if (!sealed) return false;
  try {
    return openSecret(sealed) === plain;
  } catch {
    return false;
  }
}

/**
 * Grava a ficha do hóspede principal da reserva, dentro da transação de quem chama (a recepção
 * em `saveFicha` e o hóspede em `submitPrecheckin`). `parse` recebe a chegada e os domínios
 * oficiais e devolve os dados validados (cada chamador tem a sua regra: formato só, ou ficha completa). Campos em
 * branco ficam vazios, menos os documentos: em branco mantém o já gravado. `keepBlank` estende
 * isso a outros campos (o pré-check-in mantém o telefone e o e-mail da reserva). Não audita:
 * devolve o hóspede e os campos que mudaram (vazio: nada gravado) para o chamador auditar.
 */
export async function writeFicha(
  tx: TenantTx,
  tenantId: string,
  reservationId: string,
  parse: (checkIn: LocalDate, domains: FnrhDomains) => FichaData,
  { keepBlank = [] }: { keepBlank?: readonly (typeof PLAIN_GUEST_FIELDS)[number][] } = {},
): Promise<{ guestId: string; fields: string[] }> {
  const r = await loadReservation(tx, { tenantId, id: reservationId });
  const g = r.guest;
  if (g.anonymizedAt) throw new GuestAnonymizedError();
  const data = parse(r.checkIn, await loadFnrhDomains(tx));
  if (birthAfterCheckIn(data.birthDate, r.checkIn)) {
    throw new ZodError([
      { code: 'custom', path: ['data', 'birthDate'], message: BIRTH_AFTER_CHECK_IN, input: '' },
    ]);
  }
  // Trocar o tipo e manter o número antigo deixaria um documento que não existe.
  if (data.documentType && data.documentType !== g.documentType && !data.documentNumber) {
    throw new ZodError([
      { code: 'custom', path: ['data', 'documentNumber'], message: NEW_DOCUMENT_NUMBER, input: '' },
    ]);
  }

  const fields: string[] = [];
  const guestData: Record<string, string | Date | null> = {};
  for (const field of PLAIN_GUEST_FIELDS) {
    const next = (data[field] ?? null) as string | null;
    if (next === null && keepBlank.includes(field)) continue;
    if (next !== (g[field] ?? null)) {
      guestData[field] = next;
      fields.push(field);
    }
  }
  // A v2 não tem tipo de nacionalidade: a coluna da 5A segue o país (`BR` → brasileiro).
  if (guestData.nationalityCountry !== undefined) {
    const country = guestData.nationalityCountry as string | null;
    guestData.nationalityType = country ? (country === 'BR' ? 'BRASILEIRO' : 'ESTRANGEIRO') : null;
  }
  const birth = data.birthDate ?? null;
  if (birth !== (g.birthDate ? fromDbDate(g.birthDate) : null)) {
    guestData.birthDate = birth ? toDbDate(parseLocalDate(birth)) : null;
    fields.push('birthDate');
  }
  for (const [field, column] of SEALED_FIELDS) {
    const plain = data[field];
    if (!plain || sameSecret(g[column], plain)) continue;
    guestData[column] = sealSecret(plain);
    fields.push(field);
  }

  const reservationData: Record<string, string | null> = {};
  for (const field of ['travelReason', 'transportMode'] as const) {
    const next = data[field] ?? null;
    if (next !== r[field]) {
      reservationData[field] = next;
      fields.push(field);
    }
  }

  if (Object.keys(guestData).length > 0) {
    // Só grava hóspede ainda não anonimizado: a LGPD pode ter vencido a corrida desde a leitura.
    const { count } = await tx.guest.updateMany({
      where: { tenantId, id: g.id, anonymizedAt: null },
      data: guestData,
    });
    if (count === 0) throw new GuestAnonymizedError();
  }
  if (Object.keys(reservationData).length > 0) {
    await tx.reservation.update({
      where: { tenantId_id: { tenantId, id: r.id } },
      data: reservationData,
    });
  }
  return { guestId: g.id, fields };
}

/**
 * A recepção grava a ficha (`frontdesk.operate`). Devolve os campos que mudaram (vazio: nada
 * gravado, nada auditado).
 */
export async function saveFicha(
  headers: Headers,
  tenantSlug: string,
  rawInput: SaveFichaInput,
): Promise<{ fields: string[] }> {
  const { userId, tenantId } = await requireMembership(headers, tenantSlug, 'frontdesk.operate');
  const { reservationId, data } = saveInput.parse(rawInput);
  return withTenant(tenantId, async (tx) => {
    // A mesma trava da anonimização (LGPD): as duas se enfileiram, nunca se cruzam.
    await lockReservation(tx, tenantId, reservationId);
    const { guestId, fields } = await writeFicha(
      tx,
      tenantId,
      reservationId,
      // Erros no caminho ['data', campo], como a action espera.
      (_checkIn, domains) => z.object({ data: fichaSchemaFor(domains) }).parse({ data }).data,
    );
    if (fields.length === 0) return { fields };
    await recordAudit(tx, {
      actorUserId: userId,
      action: 'guest.ficha_updated',
      entity: 'guest',
      entityId: guestId,
      metadata: { fields },
    });
    return { fields };
  });
}
