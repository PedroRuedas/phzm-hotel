/**
 * Ficha de cada hóspede da reserva no formato da FNRH, pela recepção (`frontdesk.operate`). As
 * regras puras (formato e completude) ficam em `ficha-rules.ts` e são reexportadas aqui; este
 * arquivo é do servidor: lê e grava no banco e cifra documentos.
 *
 * - Hóspedes da reserva só por `reservationGuests` (o principal e os acompanhantes, Fase 5B
 *   §5.2.1). Motivo da viagem e meio de transporte são da reserva: valem para todos.
 * - CPF, número do documento e documento do responsável são cifrados com `sealSecret` (como o
 *   `cpfEnc` da reserva direta) e nunca voltam inteiros para a tela: o formulário mostra só o
 *   final. Campo de documento em branco mantém o que já está gravado. CPF e passaporte também
 *   gravam o hash de busca (`cpfLookup`, `passportLookup`), sem o valor em claro.
 * - O audit `guest.ficha_updated` leva só os nomes dos campos que mudaram, nunca valores.
 * - Ficha incompleta não bloqueia nada: `fichaStatus` só avisa. O que vai ao governo é decidido
 *   por `fnrhReady`, e gravar a ficha recalcula os envios (`reconcileFnrh`, Fase 5B §5.3.3).
 */
import { ZodError, z } from 'zod';

import { fromDbDate, parseLocalDate, toDbDate, type LocalDate } from '@/lib/dates';
import { recordAudit } from '@/modules/audit/audit';
import { readinessOf, reconcileFnrh } from '@/modules/fnrh/enqueue';
import {
  phoneLookupOf,
  whatsappOptInState,
  type WhatsappOptInState,
} from '@/modules/messages/consent';
import { maskCpf } from '@/modules/payments/cpf';
import { lockReservation } from '@/modules/reservations/shared';
import { NotFoundError } from '@/server/auth/errors';
import { requireMembership } from '@/server/auth/session';
import { withTenant, type TenantTx } from '@/server/db/tenant';
import { lookupHash, openSecret, sealSecret } from '@/server/security/secrets';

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
import { guestCapacity, reservationGuests, type ReservationGuestRow } from './reservation-guests';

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
  whatsappOptInAt: true,
  whatsappOptOutAt: true,
} as const;

const RESERVATION_SELECT = {
  id: true,
  guestId: true,
  createdAt: true,
  travelReason: true,
  transportMode: true,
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

/** Campos da reserva na ficha (valem para todos os hóspedes dela). */
const RESERVATION_FIELDS = ['travelReason', 'transportMode'] as const;

type KeepBlankField = (typeof PLAIN_GUEST_FIELDS)[number] | (typeof RESERVATION_FIELDS)[number];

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

function openOrNull(sealed: string | null): string | null {
  if (!sealed) return null;
  try {
    return openSecret(sealed);
  } catch {
    return null;
  }
}

/** Passaporte para o hash de busca: maiúsculas, sem espaços. */
export function passportLookupValue(number: string): string {
  return number.toUpperCase().replace(/\s+/g, '');
}

/** A ficha de um hóspede: texto em claro, documentos só com o final. */
export interface GuestFichaView {
  guestId: string;
  isPrimary: boolean;
  /** Responsável que também é hóspede da reserva (menor de idade). */
  guardianGuestId: string | null;
  anonymized: boolean;
  /** Já foi ao governo (FNRH): não dá mais para remover da reserva. */
  sentToFnrh: boolean;
  /** A ficha pode ir ao governo (`fnrhReady`: completa e com documento aceito). */
  fnrhReady: boolean;
  /** A recepção marcou "Não enviar este hóspede ao governo". */
  fnrhExcluded: boolean;
  values: Record<(typeof PLAIN_GUEST_FIELDS)[number], string> & {
    birthDate: string;
    travelReason: string;
    transportMode: string;
  };
  /** O que já está gravado de cada documento, mascarado (null: nada gravado). */
  documents: { cpf: string | null; documentNumber: string | null; guardianDocument: string | null };
  status: FichaStatus;
  /** Raça ou deficiência gravada (os valores só com "Mostrar", `revealSensitive`). */
  hasSensitive: boolean;
  /** Autorização de avisos pelo WhatsApp (spec 5B §5.5.2). */
  whatsapp: WhatsappOptInState;
}

export interface FichaView {
  reservationId: string;
  checkIn: LocalDate;
  /** Quantas pessoas a reserva comporta (contando o principal). */
  capacity: number;
  /** O principal primeiro, depois os acompanhantes na ordem em que entraram. */
  guests: GuestFichaView[];
  /** O último link de pré-check-in emitido (o token não volta: só existe no link enviado). */
  precheckin: { expiresAt: Date; submittedAt: Date | null } | null;
  /** As opções oficiais da FNRH para os selects do formulário. */
  domains: FnrhDomains;
}

/** As fichas dos hóspedes da reserva `code`, para a tela da recepção. */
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
    const rows = await reservationGuests(tx, tenantId, r.id);
    const guests = await tx.guest.findMany({
      where: { tenantId, id: { in: rows.map((row) => row.guestId) } },
      select: GUEST_SELECT,
    });
    const byId = new Map(guests.map((g) => [g.id, g]));
    const sent = await tx.fnrhSubmission.findMany({
      where: { tenantId, reservationId: r.id, status: 'SENT', guestId: { not: null } },
      select: { guestId: true },
    });
    const sentIds = new Set(sent.map((s) => s.guestId));
    // Só se há algo informado: nada é decifrado aqui.
    const sensitive = await tx.guestSensitive.findMany({
      where: {
        tenantId,
        guestId: { in: rows.map((row) => row.guestId) },
        OR: [
          { raceEnc: { not: null } },
          { disabilityEnc: { not: null } },
          { disabilityTypeEnc: { not: null } },
        ],
      },
      select: { guestId: true },
    });
    const sensitiveIds = new Set(sensitive.map((s) => s.guestId));
    const ready = readinessOf(rows, byId, r, domains, r.checkIn);

    const views = rows.flatMap((row): GuestFichaView[] => {
      const g = byId.get(row.guestId);
      if (!g) return [];
      const status = fichaStatus(
        { ...g, guardianGuestId: row.guardianGuestId },
        r,
        r.checkIn,
        domains,
      );
      const values = Object.fromEntries(
        PLAIN_GUEST_FIELDS.map((field) => [field, g[field] ?? '']),
      ) as GuestFichaView['values'];
      values.birthDate = g.birthDate ? fromDbDate(g.birthDate) : '';
      values.travelReason = r.travelReason ?? '';
      values.transportMode = r.transportMode ?? '';
      // Código que o governo não aceita mais: o select aparece vazio, com a dica (§5.4.3).
      for (const field of status.stale) values[field] = '';
      return [
        {
          guestId: g.id,
          isPrimary: row.isPrimary,
          guardianGuestId: row.guardianGuestId,
          anonymized: g.anonymizedAt !== null,
          sentToFnrh: row.fnrhHospedeId !== null || sentIds.has(g.id),
          fnrhReady: ready.get(g.id) ?? false,
          fnrhExcluded: row.fnrhExcludedAt !== null,
          values,
          documents: {
            cpf: maskedCpf(g.cpfEnc),
            documentNumber: tail(g.documentNumberEnc),
            guardianDocument: tail(g.guardianDocumentEnc),
          },
          status,
          hasSensitive: sensitiveIds.has(g.id),
          whatsapp: whatsappOptInState(g),
        },
      ];
    });
    return {
      reservationId: r.id,
      checkIn: r.checkIn,
      capacity: await guestCapacity(tx, tenantId, r.id),
      guests: views,
      precheckin: r.preCheckins[0] ?? null,
      domains,
    };
  });
}

const saveInput = z.object({
  reservationId: z.uuid(),
  guestId: z.uuid(),
  data: z.record(z.string(), z.unknown()),
});

export interface SaveFichaInput {
  reservationId: string;
  guestId: string;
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

export interface WriteFichaOptions {
  /** Campos que, em branco, mantêm o gravado (documentos já fazem isso sempre). */
  keepBlank?: readonly KeepBlankField[];
  /** Só preenche o que hoje está vazio (pré-check-in que casou com um hóspede, gov.br). */
  onlyEmpty?: boolean;
  /** Relógio injetável, repassado ao `reconcileFnrh` (próxima tentativa das linhas novas). */
  now?: Date;
}

/**
 * Grava a ficha do hóspede `guestId` da reserva, dentro da transação de quem chama (a recepção
 * em `saveFicha`, os acompanhantes e o hóspede em `submitPrecheckin`). O hóspede precisa ser da
 * reserva (`reservationGuests`), senão 404. `parse` recebe a chegada e os domínios oficiais e
 * devolve os dados validados (cada chamador tem a sua regra: formato só, ou ficha completa).
 * Campos em branco ficam vazios, menos os documentos: em branco mantém o já gravado.
 * `keepBlank` estende isso a outros campos (o pré-check-in mantém o telefone e o e-mail da
 * reserva). Não audita: devolve o hóspede e os campos que mudaram (vazio: nada gravado) para o
 * chamador auditar. Gravou algo: recalcula os envios à FNRH da reserva (`reconcileFnrh`; quem
 * muda mais coisas depois, como o responsável no pré-check-in, chama de novo no fim).
 */
export async function writeFicha(
  tx: TenantTx,
  tenantId: string,
  reservationId: string,
  guestId: string,
  parse: (checkIn: LocalDate, domains: FnrhDomains) => FichaData,
  { keepBlank = [], onlyEmpty = false, now }: WriteFichaOptions = {},
): Promise<{ guestId: string; fields: string[] }> {
  const r = await loadReservation(tx, { tenantId, id: reservationId });
  const rows = await reservationGuests(tx, tenantId, reservationId);
  if (!rows.some((row) => row.guestId === guestId)) throw new NotFoundError();
  const g = await tx.guest.findFirst({ where: { tenantId, id: guestId }, select: GUEST_SELECT });
  if (!g) throw new NotFoundError();
  if (g.anonymizedAt) throw new GuestAnonymizedError();
  const data = parse(r.checkIn, await loadFnrhDomains(tx));
  if (birthAfterCheckIn(data.birthDate, r.checkIn)) {
    throw new ZodError([
      { code: 'custom', path: ['data', 'birthDate'], message: BIRTH_AFTER_CHECK_IN, input: '' },
    ]);
  }
  // Trocar o tipo e manter o número antigo deixaria um documento que não existe.
  const typeChanges =
    Boolean(data.documentType) &&
    data.documentType !== g.documentType &&
    !(onlyEmpty && g.documentType);
  if (typeChanges && !data.documentNumber) {
    throw new ZodError([
      { code: 'custom', path: ['data', 'documentNumber'], message: NEW_DOCUMENT_NUMBER, input: '' },
    ]);
  }

  const fields: string[] = [];
  const guestData: Record<string, string | Date | null> = {};
  for (const field of PLAIN_GUEST_FIELDS) {
    const current = g[field] ?? null;
    if (onlyEmpty && current !== null) continue;
    const next = (data[field] ?? null) as string | null;
    if (next === null && keepBlank.includes(field)) continue;
    if (next !== current) {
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
  const currentBirth = g.birthDate ? fromDbDate(g.birthDate) : null;
  if (!(onlyEmpty && currentBirth !== null) && birth !== currentBirth) {
    guestData.birthDate = birth ? toDbDate(parseLocalDate(birth)) : null;
    fields.push('birthDate');
  }
  const written: Partial<Record<(typeof SEALED_FIELDS)[number][0], string>> = {};
  for (const [field, column] of SEALED_FIELDS) {
    const plain = data[field];
    if (!plain || sameSecret(g[column], plain)) continue;
    if (onlyEmpty && g[column]) continue;
    guestData[column] = sealSecret(plain);
    written[field] = plain;
    fields.push(field);
  }
  // Hashes de busca: CPF (só dígitos depois do parse), passaporte (maiúsculas, sem espaços) e
  // telefone (forma do WhatsApp), este sempre que o telefone muda.
  if (written.cpf) guestData.cpfLookup = lookupHash(written.cpf);
  if (guestData.phone !== undefined) {
    guestData.phoneLookup = phoneLookupOf(guestData.phone as string | null);
  }
  if (written.documentNumber !== undefined || guestData.documentType !== undefined) {
    const type =
      guestData.documentType !== undefined
        ? (guestData.documentType as string | null)
        : g.documentType;
    const number = written.documentNumber ?? openOrNull(g.documentNumberEnc);
    guestData.passportLookup =
      type === 'PASSAPORTE' && number ? lookupHash(passportLookupValue(number)) : null;
  }

  const reservationData: Record<string, string | null> = {};
  for (const field of RESERVATION_FIELDS) {
    const current = r[field];
    if (onlyEmpty && current !== null) continue;
    const next = data[field] ?? null;
    if (next === null && keepBlank.includes(field)) continue;
    if (next !== current) {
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
  if (fields.length > 0) await reconcileFnrh(tx, tenantId, reservationId, { now });
  return { guestId: g.id, fields };
}

/** O id do hóspede principal entre os hóspedes da reserva. */
export function primaryOf(rows: readonly ReservationGuestRow[]): string | null {
  return rows.find((row) => row.isPrimary)?.guestId ?? null;
}

/**
 * A recepção grava a ficha de um hóspede da reserva (`frontdesk.operate`; passa com o hotel
 * suspenso, como os documentos e a FNRH). Devolve os campos que mudaram (vazio: nada gravado,
 * nada auditado).
 */
export async function saveFicha(
  headers: Headers,
  tenantSlug: string,
  rawInput: SaveFichaInput,
  now: Date = new Date(),
): Promise<{ fields: string[] }> {
  const { userId, tenantId } = await requireMembership(headers, tenantSlug, 'frontdesk.operate', {
    allowWhenSuspended: true,
  });
  const parsed = saveInput.safeParse(rawInput);
  // Ids malformados: 404, como hóspede de outra reserva. Dados inválidos: erro por campo.
  if (!parsed.success) {
    if (parsed.error.issues.some((i) => i.path[0] !== 'data')) throw new NotFoundError();
    throw parsed.error;
  }
  const { reservationId, guestId, data } = parsed.data;
  return withTenant(tenantId, async (tx) => {
    // A mesma trava da anonimização (LGPD): as duas se enfileiram, nunca se cruzam.
    await lockReservation(tx, tenantId, reservationId);
    const rows = await reservationGuests(tx, tenantId, reservationId);
    const isPrimary = primaryOf(rows) === guestId;
    const { fields } = await writeFicha(
      tx,
      tenantId,
      reservationId,
      guestId,
      // Erros no caminho ['data', campo], como a action espera.
      (_checkIn, domains) => z.object({ data: fichaSchemaFor(domains) }).parse({ data }).data,
      // Acompanhante com motivo ou transporte em branco não apaga os da reserva.
      { keepBlank: isPrimary ? [] : RESERVATION_FIELDS, now },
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
