/**
 * Envio da fila FNRH de um hotel (spec Fase 5B §5.3.3), chamado pelo job `fnrh.submit`.
 *
 * Por hotel, tudo em `withTenant` (a `fnrh_submission` não tem política para o owner):
 * 1. Linhas `PROCESSING` paradas há mais de 10 min (o worker caiu no meio) voltam a `PENDING`.
 * 2. Sem acesso (`getFnrhAccess`: sem conexão, `NEEDS_RECONNECT` ou selo que não abre): nada sai,
 *    e as linhas `PENDING` (as que voltaram no passo 1 ou de uma nova tentativa gravada com a
 *    conexão caindo no meio) viram `BLOCKED`/`SEM_CONEXAO` ou `CONEXAO_RECUSADA`.
 * 3. Por linha `PENDING` vencida, na ordem de criação das reservas: numa transação que trava a
 *    reserva (a mesma trava do check-in, da ficha e dos acompanhantes), relê a linha, exige o
 *    `REGISTER` `SENT` para `ADD_GUEST` e `CHECKOUT`, confere `fnrhReady` de novo (não pronto →
 *    `BLOCKED`), monta o corpo e marca `PROCESSING`.
 * 4. Chama o governo fora de transação e grava o resultado numa transação nova, com a mesma
 *    trava e a guarda pelo status lido (`PROCESSING`): `SENT` com os ids, nova tentativa,
 *    `FAILED` ou, no `UNAUTHORIZED`, a conexão vira `NEEDS_RECONNECT` e o hotel para nesta passada.
 *    No `ADD_GUEST`, o id do hóspede incluído vai para a linha logo depois do POST, antes dos
 *    PATCH: uma nova tentativa não inclui de novo quem não tem documento próprio (o menor).
 *
 * Roda com o hotel suspenso (a ficha é obrigação legal). Nada daqui vai para log, audit ou Sentry
 * com CPF, nome ou corpo enviado: só ids e códigos curtos (`FNRH_400_numero_documento`).
 */
import { z } from 'zod';

import { fromDbDate, type LocalDate } from '@/lib/dates';
import { recordAudit } from '@/modules/audit/audit';
import { loadFnrhDomains } from '@/modules/guests/fnrh-domains';
import { guardianDocumentFor, type GuardianDocument } from '@/modules/guests/guardian-document';
import { reservationGuests } from '@/modules/guests/reservation-guests';
import { lockReservation } from '@/modules/reservations/shared';
import { withTenant, type TenantTx } from '@/server/db/tenant';
import { openBound, openSecret, SecretError } from '@/server/security/secrets';

import { getFnrhAccess, markFnrhNeedsReconnect } from './access';
import {
  FnrhError,
  type AddGuestBody,
  type FnrhClient,
  type FnrhCredential,
  type FnrhRegisteredGuest,
  type RegisterBody,
} from './api/client';
import { FICHA_INCOMPLETA, FNRH_READY_GUEST_SELECT, readinessOf, reconcileFnrh } from './enqueue';
import {
  buildAddGuestBody,
  buildRegisterBody,
  eventTimeFallback,
  FnrhPayloadError,
  toFnrhPessoa,
  type FnrhGuestInput,
  type FnrhRegisterReservation,
  type FnrhSensitiveInput,
} from './payload';

/** Linhas por hotel e por passada (o resto fica para o próximo minuto). */
export const FNRH_SUBMIT_BATCH = 50;
/** `PROCESSING` há mais que isso é envio interrompido. */
export const FNRH_PROCESSING_TIMEOUT_MS = 10 * 60_000;

const MINUTE = 60_000;
const HOUR = 60 * MINUTE;
const RETRY_DELAYS_MS = [MINUTE, 5 * MINUTE, 15 * MINUTE, HOUR, 6 * HOUR, 24 * HOUR] as const;

/**
 * Espera antes da próxima tentativa, depois de `attempts` tentativas feitas: 1 min, 5 min,
 * 15 min, 1 h, 6 h, 24 h; depois `null` (desiste: `FAILED`).
 */
export function fnrhRetryDelayMs(attempts: number): number | null {
  if (!Number.isInteger(attempts) || attempts < 1) return null;
  return RETRY_DELAYS_MS[attempts - 1] ?? null;
}

/** Um hóspede da reserva como o envio precisa: a ficha aberta e o que decide quem vai. */
export interface FnrhSubmitGuest {
  guestId: string;
  isPrimary: boolean;
  /** "Não enviar este hóspede ao governo". */
  excluded: boolean;
  birthDate: LocalDate;
  input: FnrhGuestInput;
  /** Linha de `guest_sensitive` aberta; `null` sem a linha. */
  sensitive: FnrhSensitiveInput | null;
  /** Documento do responsável (menor), por `guardianDocumentFor`. */
  guardian: GuardianDocument | null;
  /** `fnrhReady`. */
  ready: boolean;
  hospedeId: string | null;
  checkedOutAt: Date | null;
}

export interface FnrhRegisterInput {
  reservation: FnrhRegisterReservation;
  fnrhReservaId: string | null;
  guests: FnrhSubmitGuest[];
  /** Algum hóspede enviado tem linha em `guest_sensitive`. */
  hasSensitive: boolean;
}

const GUEST_SELECT = {
  ...FNRH_READY_GUEST_SELECT,
  socialName: true,
  complement: true,
  state: true,
} as const;

function openOrNull(sealed: string | null): string | null {
  return sealed ? openSecret(sealed) : null;
}

function openSensitive(sealed: string | null, aad: string): string | null {
  return sealed ? openBound(sealed, 'sensitive', aad) : null;
}

/**
 * Lê e abre tudo o que o envio da reserva precisa. Único lugar que abre `cpfEnc`,
 * `documentNumberEnc`, `guardianDocumentEnc` e `guest_sensitive` para a FNRH. Roda dentro da
 * transação de leitura; a chamada ao governo vem depois, fora dela. Selo que não abre lança
 * `SecretError`.
 */
export async function loadRegisterInput(
  tx: TenantTx,
  tenantId: string,
  reservationId: string,
): Promise<FnrhRegisterInput> {
  const r = await tx.reservation.findFirst({
    where: { tenantId, id: reservationId },
    select: {
      code: true,
      channel: true,
      status: true,
      createdAt: true,
      checkedInAt: true,
      checkedOutAt: true,
      travelReason: true,
      transportMode: true,
      fnrhReservaId: true,
      stays: { orderBy: { checkIn: 'asc' }, select: { checkIn: true, checkOut: true } },
    },
  });
  if (!r) throw new Error('FNRH_RESERVA_INEXISTENTE');
  const tenant = await tx.tenant.findUniqueOrThrow({
    where: { id: tenantId },
    select: { timezone: true, checkInTime: true, checkOutTime: true },
  });
  const stays = r.stays.map((s) => ({
    checkIn: fromDbDate(s.checkIn),
    checkOut: fromDbDate(s.checkOut),
  }));
  const firstIn = stays[0]?.checkIn ?? fromDbDate(r.createdAt);
  const lastOut = stays.reduce<LocalDate>(
    (max, s) => (s.checkOut > max ? s.checkOut : max),
    firstIn,
  );
  // Check-in ou check-out antes da migração da 5B (sem a coluna): a data no horário do hotel.
  const checkedInAt =
    r.checkedInAt ?? eventTimeFallback(firstIn, tenant.timezone, tenant.checkInTime);
  const checkedOutAt =
    r.checkedOutAt ??
    (r.status === 'CHECKED_OUT'
      ? eventTimeFallback(lastOut, tenant.timezone, tenant.checkOutTime)
      : null);

  const rows = await reservationGuests(tx, tenantId, reservationId);
  const ids = new Set<string>();
  for (const row of rows) {
    ids.add(row.guestId);
    if (row.guardianGuestId) ids.add(row.guardianGuestId);
  }
  const found = await tx.guest.findMany({
    where: { tenantId, id: { in: [...ids] } },
    select: GUEST_SELECT,
  });
  const byId = new Map(found.map((g) => [g.id, g]));
  const sensitiveRows = await tx.guestSensitive.findMany({
    where: { tenantId, guestId: { in: rows.map((row) => row.guestId) } },
    select: { guestId: true, raceEnc: true, disabilityEnc: true, disabilityTypeEnc: true },
  });
  const sensitiveById = new Map(sensitiveRows.map((s) => [s.guestId, s]));
  const ready = readinessOf(rows, byId, r, await loadFnrhDomains(tx), firstIn);

  const guests: FnrhSubmitGuest[] = [];
  for (const row of rows) {
    const g = byId.get(row.guestId);
    if (!g) continue;
    const cpf = openOrNull(g.cpfEnc);
    const documentNumber = openOrNull(g.documentNumberEnc);
    const guardianDocument = openOrNull(g.guardianDocumentEnc);
    const guardianRow = row.guardianGuestId ? byId.get(row.guardianGuestId) : undefined;
    const guardian = guardianDocumentFor({
      guardianGuest: guardianRow
        ? {
            cpf: openOrNull(guardianRow.cpfEnc),
            documentType: guardianRow.documentType,
            documentNumber: openOrNull(guardianRow.documentNumberEnc),
          }
        : null,
      guardianDocument,
    });
    const s = sensitiveById.get(row.guestId);
    const aad = `${tenantId}:${row.guestId}`;
    // Sem data de nascimento a ficha não fica pronta (`fnrhReady`) e o corpo nunca é montado; o
    // vazio só faria `toFnrhPessoa` lançar `FNRH_PAYLOAD_data_nascimento`.
    const birthDate = (g.birthDate ? fromDbDate(g.birthDate) : '') as LocalDate;
    guests.push({
      guestId: row.guestId,
      isPrimary: row.isPrimary,
      excluded: row.fnrhExcludedAt !== null,
      birthDate,
      input: {
        guestId: row.guestId,
        name: g.name,
        socialName: g.socialName,
        birthDate,
        gender: g.gender ?? '',
        cpf,
        documentType: g.documentType,
        documentNumber,
        nationalityCountry: g.nationalityCountry,
        residenceCountry: g.residenceCountry,
        cityCode: g.cityCode,
        uf: g.state,
        street: g.street,
        number: g.number,
        complement: g.complement,
        district: g.district,
        zip: g.zipCode,
        email: g.email,
        phone: g.phone,
        guardianDocument,
      },
      sensitive: s
        ? {
            race: openSensitive(s.raceEnc, aad),
            disability: openSensitive(s.disabilityEnc, aad),
            disabilityType: openSensitive(s.disabilityTypeEnc, aad),
          }
        : null,
      guardian,
      ready: ready.get(row.guestId) ?? false,
      hospedeId: row.fnrhHospedeId,
      checkedOutAt: row.fnrhCheckedOutAt,
    });
  }

  return {
    reservation: {
      code: r.code,
      channel: r.channel,
      stays,
      checkedInAt,
      checkedOutAt,
      travelReason: r.travelReason,
      transportMode: r.transportMode,
      status: r.status,
    },
    fnrhReservaId: r.fnrhReservaId,
    guests,
    hasSensitive: guests.some((g) => !g.excluded && g.sensitive !== null),
  };
}

/** A linha lida da fila (o job lê o outbox como fronteira). */
const rowSchema = z.object({
  id: z.string().min(1),
  reservationId: z.string().min(1),
  guestId: z.string().nullable(),
  operation: z.enum(['REGISTER', 'ADD_GUEST', 'CHECKOUT']),
});

type QueueRow = z.infer<typeof rowSchema>;

/** Hóspede enviado, para casar com os ids que o governo devolve. */
interface SentGuest {
  guestId: string;
  isPrimary: boolean;
  documentNumber: string | null;
}

type Prepared =
  | {
      kind: 'register';
      attempts: number;
      body: RegisterBody;
      code: string;
      guests: SentGuest[];
      checkedOutAt: Date | null;
      hasSensitive: boolean;
    }
  | {
      kind: 'add';
      attempts: number;
      reservaId: string;
      /** Já incluído numa tentativa anterior (o id ficou na linha): só faltam os PATCH. */
      source: { hospedeId: string } | { body: AddGuestBody };
      guest: SentGuest;
      checkedInAt: Date;
      checkedOutAt: Date | null;
      hasSensitive: boolean;
    }
  | {
      kind: 'checkout';
      attempts: number;
      guestId: string;
      hospedeId: string;
      checkedOutAt: Date;
    }
  | { kind: 'done'; outcome: 'skipped' | 'blocked' | 'failed' | 'sent' };

type Called =
  | { kind: 'registered'; reservaId: string; hospedes: FnrhRegisteredGuest[] }
  | { kind: 'added'; hospedeId: string }
  | { kind: 'checked_out' };

export type TenantFnrhResult = {
  sent: number;
  failed: number;
  blocked: number;
  /** O governo recusou a credencial: a conexão virou `NEEDS_RECONNECT` e o hotel parou. */
  unauthorized: boolean;
};

async function audit(
  tx: TenantTx,
  action: 'fnrh.submitted' | 'fnrh.failed',
  submissionId: string,
  metadata: Record<string, unknown>,
): Promise<void> {
  await recordAudit(tx, {
    actorUserId: null,
    action,
    entity: 'fnrh_submission',
    entityId: submissionId,
    metadata: { submissionId, ...metadata },
  });
}

/** `FAILED` com o código, guardado pelo status lido, e o audit `fnrh.failed`. */
async function fail(
  tx: TenantTx,
  tenantId: string,
  row: QueueRow,
  from: 'PENDING' | 'PROCESSING',
  code: string,
): Promise<void> {
  const lastError = code.slice(0, 64);
  const { count } = await tx.fnrhSubmission.updateMany({
    where: { tenantId, id: row.id, status: from },
    data: { status: 'FAILED', lastError },
  });
  if (count > 0)
    await audit(tx, 'fnrh.failed', row.id, { operation: row.operation, code: lastError });
}

/** Linha que não tem mais o que enviar (hóspede fora do envio, reserva sem saída). */
async function cancel(tx: TenantTx, tenantId: string, row: QueueRow): Promise<void> {
  await tx.fnrhSubmission.updateMany({
    where: { tenantId, id: row.id, status: 'PENDING' },
    data: { status: 'CANCELLED' },
  });
}

function sentGuest(g: FnrhSubmitGuest): SentGuest {
  return {
    guestId: g.guestId,
    isPrimary: g.isPrimary,
    documentNumber: toFnrhPessoa(g.input, g.sensitive).documento_id?.numero_documento ?? null,
  };
}

/**
 * Prepara o envio na transação que trava a reserva: relê a linha, confere o que a operação
 * exige, monta o corpo e marca `PROCESSING` (guardado pelo `PENDING` lido).
 */
async function prepare(
  tx: TenantTx,
  tenantId: string,
  row: QueueRow,
  now: Date,
): Promise<Prepared> {
  await lockReservation(tx, tenantId, row.reservationId);
  const current = await tx.fnrhSubmission.findFirst({
    where: { tenantId, id: row.id },
    select: { status: true, attempts: true, fnrhId: true },
  });
  if (current?.status !== 'PENDING') return { kind: 'done', outcome: 'skipped' };
  let registerFnrhId: string | null = null;
  if (row.operation !== 'REGISTER') {
    const register = await tx.fnrhSubmission.findFirst({
      where: { tenantId, reservationId: row.reservationId, operation: 'REGISTER' },
      select: { status: true, fnrhId: true },
    });
    if (register?.status !== 'SENT') return { kind: 'done', outcome: 'skipped' };
    registerFnrhId = register.fnrhId;
  }

  let prepared: Exclude<Prepared, { kind: 'done' }>;
  const attempts = current.attempts + 1;
  try {
    const input = await loadRegisterInput(tx, tenantId, row.reservationId);
    const block = async (): Promise<Prepared> => {
      await tx.fnrhSubmission.updateMany({
        where: { tenantId, id: row.id, status: 'PENDING' },
        data: { status: 'BLOCKED', lastError: FICHA_INCOMPLETA },
      });
      return { kind: 'done', outcome: 'blocked' };
    };

    if (row.operation === 'REGISTER') {
      const included = input.guests.filter((g) => !g.excluded);
      // Um código pode ter ficado inativo desde o enfileiramento: a linha volta a parar.
      if (!included.every((g) => g.ready)) return await block();
      const body = buildRegisterBody(
        input.reservation,
        included.map((g) => ({
          isPrimary: g.isPrimary,
          pessoa: toFnrhPessoa(g.input, g.sensitive),
          birthDate: g.birthDate,
          guardian: g.guardian,
        })),
      );
      prepared = {
        kind: 'register',
        attempts,
        body,
        code: input.reservation.code,
        guests: included.map(sentGuest),
        checkedOutAt: input.reservation.checkedOutAt,
        hasSensitive: input.hasSensitive,
      };
    } else {
      const guest = input.guests.find((g) => g.guestId === row.guestId);
      if (row.operation === 'ADD_GUEST') {
        if (!guest || guest.excluded) {
          await cancel(tx, tenantId, row);
          return { kind: 'done', outcome: 'skipped' };
        }
        // Incluído numa tentativa anterior: o governo já tem o hóspede, nada de corpo novo.
        const included = current.fnrhId;
        if (!included && !guest.ready) return await block();
        const reservaId = input.fnrhReservaId ?? registerFnrhId;
        if (!reservaId) {
          await fail(tx, tenantId, row, 'PENDING', 'FNRH_SEM_RESERVA');
          return { kind: 'done', outcome: 'failed' };
        }
        prepared = {
          kind: 'add',
          attempts,
          reservaId,
          source: included
            ? { hospedeId: included }
            : {
                body: buildAddGuestBody(input.reservation, {
                  pessoa: toFnrhPessoa(guest.input, guest.sensitive),
                  birthDate: guest.birthDate,
                  guardian: guest.guardian,
                }),
              },
          guest: included
            ? { guestId: guest.guestId, isPrimary: guest.isPrimary, documentNumber: null }
            : sentGuest(guest),
          checkedInAt: input.reservation.checkedInAt,
          checkedOutAt: input.reservation.checkedOutAt,
          hasSensitive: guest.sensitive !== null,
        };
      } else {
        const checkedOutAt = input.reservation.checkedOutAt;
        if (!guest?.hospedeId || !checkedOutAt) {
          await cancel(tx, tenantId, row);
          return { kind: 'done', outcome: 'skipped' };
        }
        if (guest.checkedOutAt) {
          // A saída já foi informada (registro com CHECKOUT_REALIZADO): nada a enviar.
          await tx.fnrhSubmission.updateMany({
            where: { tenantId, id: row.id, status: 'PENDING' },
            data: { status: 'SENT', sentAt: now, fnrhId: guest.hospedeId, lastError: null },
          });
          return { kind: 'done', outcome: 'sent' };
        }
        prepared = {
          kind: 'checkout',
          attempts,
          guestId: guest.guestId,
          hospedeId: guest.hospedeId,
          checkedOutAt,
        };
      }
    }
  } catch (err) {
    // Dado que falta no corpo (o `fnrhReady` devia ter barrado) ou selo que não abre: tentar
    // de novo não resolve. Só o código vai para a linha e o audit.
    if (err instanceof FnrhPayloadError) {
      await fail(tx, tenantId, row, 'PENDING', err.message);
      return { kind: 'done', outcome: 'failed' };
    }
    if (err instanceof SecretError) {
      await fail(tx, tenantId, row, 'PENDING', 'SELO_INVALIDO');
      return { kind: 'done', outcome: 'failed' };
    }
    throw err;
  }

  const { count } = await tx.fnrhSubmission.updateMany({
    where: { tenantId, id: row.id, status: 'PENDING' },
    data: { status: 'PROCESSING', attempts, updatedAt: now },
  });
  if (count === 0) return { kind: 'done', outcome: 'skipped' };
  return prepared;
}

/** Erro que só confirma o que já está feito (check-in ou check-out repetido). */
function alreadyDone(err: unknown): boolean {
  return err instanceof FnrhError && err.code === 'CONFLICT';
}

/**
 * A chamada ao governo, fora de transação. `saveIncluded` grava o id do hóspede incluído antes
 * dos PATCH do `ADD_GUEST`.
 */
async function call(
  client: FnrhClient,
  cred: FnrhCredential,
  p: Exclude<Prepared, { kind: 'done' }>,
  saveIncluded: (hospedeId: string) => Promise<void>,
): Promise<Called> {
  if (p.kind === 'register') {
    try {
      const res = await client.registerStay(cred, p.body);
      return { kind: 'registered', reservaId: res.reservaId, hospedes: res.hospedes };
    } catch (err) {
      // Já registrada (nova tentativa depois de um tempo esgotado): lê os ids em vez de falhar.
      if (!(err instanceof FnrhError && err.code === 'CONFLICT')) throw err;
      const found = await client.findReservation(cred, p.code);
      if (!found) throw err;
      const list = await client.listReservationGuests(cred, found.reservaId);
      return {
        kind: 'registered',
        reservaId: found.reservaId,
        hospedes: list.map((h) => ({ ...h, isPrincipal: false })),
      };
    }
  }
  if (p.kind === 'add') {
    let hospedeId: string;
    if ('hospedeId' in p.source) {
      hospedeId = p.source.hospedeId;
    } else {
      // Antes de incluir, confere se uma tentativa anterior já incluiu (pelo documento; sem
      // documento próprio, só o id gravado na linha evita a inclusão repetida).
      const list = await client.listReservationGuests(cred, p.reservaId);
      const doc = p.guest.documentNumber;
      hospedeId =
        (doc ? list.find((h) => h.numeroDocumento === doc)?.hospedeId : undefined) ??
        (await client.addGuest(cred, p.reservaId, p.source.body)).hospedeId;
      await saveIncluded(hospedeId);
    }
    // 🟡 a validar em homologação se o POST já faz o check-in: o PATCH garante os dois passos.
    try {
      await client.checkinGuest(cred, hospedeId, p.checkedInAt);
    } catch (err) {
      if (!alreadyDone(err)) throw err;
    }
    if (p.checkedOutAt) {
      try {
        await client.checkoutGuest(cred, hospedeId, p.checkedOutAt);
      } catch (err) {
        if (!alreadyDone(err)) throw err;
      }
    }
    return { kind: 'added', hospedeId };
  }
  try {
    await client.checkoutGuest(cred, p.hospedeId, p.checkedOutAt);
  } catch (err) {
    // Saída já informada (nova tentativa depois de um PROCESSING preso): está feito.
    if (!alreadyDone(err)) throw err;
  }
  return { kind: 'checked_out' };
}

/**
 * Casa os hóspedes enviados com os ids do governo: pelo número do documento, depois o principal
 * pelo `is_principal`, depois os que sobraram na ordem (o menor sem documento próprio).
 */
export function matchHospedes(
  guests: readonly SentGuest[],
  hospedes: readonly FnrhRegisteredGuest[],
): Map<string, string> {
  const free = [...hospedes];
  const out = new Map<string, string>();
  const take = (guestId: string, index: number) => {
    if (index < 0) return;
    const [h] = free.splice(index, 1);
    if (h) out.set(guestId, h.hospedeId);
  };
  for (const g of guests) {
    if (g.documentNumber)
      take(
        g.guestId,
        free.findIndex((h) => h.numeroDocumento === g.documentNumber),
      );
  }
  for (const g of guests) {
    if (g.isPrimary && !out.has(g.guestId))
      take(
        g.guestId,
        free.findIndex((h) => h.isPrincipal),
      );
  }
  for (const g of guests) {
    if (!out.has(g.guestId) && free.length > 0) take(g.guestId, 0);
  }
  return out;
}

/** Grava o id do hóspede no governo; o principal sem a linha em `reservation_guest` ganha a dele. */
async function writeHospede(
  tx: TenantTx,
  tenantId: string,
  reservationId: string,
  guest: SentGuest,
  hospedeId: string,
  checkedOutAt: Date | null,
): Promise<void> {
  const data = checkedOutAt
    ? { fnrhHospedeId: hospedeId, fnrhCheckedOutAt: checkedOutAt }
    : { fnrhHospedeId: hospedeId };
  await tx.reservationGuest.upsert({
    where: { tenantId_reservationId_guestId: { tenantId, reservationId, guestId: guest.guestId } },
    create: {
      tenantId,
      reservationId,
      guestId: guest.guestId,
      isPrimary: guest.isPrimary,
      position: 0,
      ...data,
    },
    update: data,
  });
}

/** Grava o envio feito: `SENT` (guardado pelo `PROCESSING`), os ids e o audit. */
async function writeSent(
  tx: TenantTx,
  tenantId: string,
  row: QueueRow,
  p: Exclude<Prepared, { kind: 'done' }>,
  res: Called,
  now: Date,
): Promise<void> {
  const fnrhId =
    res.kind === 'registered' ? res.reservaId : res.kind === 'added' ? res.hospedeId : null;
  await tx.fnrhSubmission.updateMany({
    where: { tenantId, id: row.id, status: 'PROCESSING' },
    data: {
      status: 'SENT',
      sentAt: now,
      lastError: null,
      ...(fnrhId ? { fnrhId } : p.kind === 'checkout' ? { fnrhId: p.hospedeId } : {}),
    },
  });
  // Os ids valem mesmo que a linha tenha mudado no meio: o governo já tem o registro.
  if (p.kind === 'register' && res.kind === 'registered') {
    await tx.reservation.updateMany({
      where: { tenantId, id: row.reservationId },
      data: { fnrhReservaId: res.reservaId },
    });
    const matched = matchHospedes(p.guests, res.hospedes);
    for (const guest of p.guests) {
      const hospedeId = matched.get(guest.guestId);
      if (!hospedeId) continue;
      // Registro com CHECKOUT_REALIZADO: a saída já foi junto.
      await writeHospede(tx, tenantId, row.reservationId, guest, hospedeId, p.checkedOutAt);
    }
  } else if (p.kind === 'add' && res.kind === 'added') {
    await writeHospede(tx, tenantId, row.reservationId, p.guest, res.hospedeId, p.checkedOutAt);
  } else if (p.kind === 'checkout') {
    await tx.reservationGuest.updateMany({
      where: { tenantId, reservationId: row.reservationId, guestId: p.guestId },
      data: { fnrhCheckedOutAt: p.checkedOutAt },
    });
  }
  await audit(tx, 'fnrh.submitted', row.id, {
    operation: row.operation,
    hasSensitive: p.kind === 'checkout' ? false : p.hasSensitive,
  });
  // A saída pode ter acontecido com o registro em voo: cria o CHECKOUT que faltar.
  await reconcileFnrh(tx, tenantId, row.reservationId, { now });
}

/** Código curto da falha (nunca a mensagem do governo nem o corpo). */
function codeOf(err: unknown): string {
  return err instanceof FnrhError ? err.detail : 'FNRH_UNEXPECTED';
}

/**
 * Falha que uma nova tentativa pode resolver: fora do ar, rede e o conflito do `REGISTER` que
 * a busca pelo código ainda não achou. No check-in/check-out o conflito já é "feito".
 */
function retryable(err: unknown, operation: QueueRow['operation']): boolean {
  if (!(err instanceof FnrhError)) return true;
  return err.code === 'UNAVAILABLE' || (err.code === 'CONFLICT' && operation === 'REGISTER');
}

type RowOutcome = 'sent' | 'failed' | 'blocked' | 'retry' | 'skipped' | 'unauthorized';

async function processRow(
  tenantId: string,
  row: QueueRow,
  client: FnrhClient,
  cred: FnrhCredential,
  now: Date,
): Promise<RowOutcome> {
  const prepared = await withTenant(tenantId, (tx) => prepare(tx, tenantId, row, now));
  if (prepared.kind === 'done') return prepared.outcome;

  // O governo já tem o hóspede: o id vale qualquer que seja o status da linha agora.
  const saveIncluded = (hospedeId: string) =>
    withTenant(tenantId, async (tx) => {
      await lockReservation(tx, tenantId, row.reservationId);
      await tx.fnrhSubmission.updateMany({
        where: { tenantId, id: row.id, fnrhId: null },
        data: { fnrhId: hospedeId },
      });
    });

  let res: Called;
  try {
    res = await call(client, cred, prepared, saveIncluded);
  } catch (err) {
    if (err instanceof FnrhError && err.code === 'UNAUTHORIZED') {
      // A linha volta à fila sem gastar a tentativa; a marcação a para junto com as outras.
      await withTenant(tenantId, (tx) =>
        tx.fnrhSubmission.updateMany({
          where: { tenantId, id: row.id, status: 'PROCESSING' },
          data: { status: 'PENDING', attempts: prepared.attempts - 1 },
        }),
      );
      await markFnrhNeedsReconnect(tenantId, 'FNRH_UNAUTHORIZED', cred);
      return 'unauthorized';
    }
    const code = codeOf(err);
    const delay = retryable(err, row.operation) ? fnrhRetryDelayMs(prepared.attempts) : null;
    return withTenant(tenantId, async (tx) => {
      await lockReservation(tx, tenantId, row.reservationId);
      if (delay !== null) {
        await tx.fnrhSubmission.updateMany({
          where: { tenantId, id: row.id, status: 'PROCESSING' },
          data: {
            status: 'PENDING',
            lastError: code.slice(0, 64),
            nextAttemptAt: new Date(now.getTime() + delay),
          },
        });
        return 'retry' as const;
      }
      await fail(tx, tenantId, row, 'PROCESSING', code);
      return 'failed' as const;
    });
  }

  await withTenant(tenantId, async (tx) => {
    await lockReservation(tx, tenantId, row.reservationId);
    await writeSent(tx, tenantId, row, prepared, res, now);
  });
  return 'sent';
}

/**
 * Envia a fila FNRH de um hotel. Sem acesso (sem conexão ou recusada), as linhas `PENDING`
 * param como no desconectar e no 401. `UNAUTHORIZED` para o hotel nesta passada (quem chama
 * manda um alerta).
 */
export async function submitTenantFnrh(
  tenantId: string,
  client: FnrhClient,
  now: Date,
): Promise<TenantFnrhResult> {
  const result: TenantFnrhResult = { sent: 0, failed: 0, blocked: 0, unauthorized: false };
  await withTenant(tenantId, (tx) =>
    tx.fnrhSubmission.updateMany({
      where: {
        tenantId,
        status: 'PROCESSING',
        updatedAt: { lt: new Date(now.getTime() - FNRH_PROCESSING_TIMEOUT_MS) },
      },
      data: { status: 'PENDING', nextAttemptAt: now },
    }),
  );
  const access = await getFnrhAccess(tenantId);
  if (!access) {
    // Linha que voltou a `PENDING` depois do desconectar ou do 401 (o passo acima, ou a nova
    // tentativa gravada com a conexão caindo durante a chamada) para com o mesmo motivo.
    await withTenant(tenantId, async (tx) => {
      const conn = await tx.fnrhConnection.findFirst({
        where: { tenantId },
        select: { status: true },
      });
      // Reconectou entre a leitura do acesso e aqui: a reconexão já recalcula a fila.
      if (conn?.status === 'CONNECTED') return;
      await tx.fnrhSubmission.updateMany({
        where: { tenantId, status: 'PENDING' },
        data: { status: 'BLOCKED', lastError: conn ? 'CONEXAO_RECUSADA' : 'SEM_CONEXAO' },
      });
    });
    return result;
  }

  const raw = await withTenant(tenantId, (tx) =>
    tx.fnrhSubmission.findMany({
      where: { tenantId, status: 'PENDING', nextAttemptAt: { lte: now } },
      orderBy: [{ reservation: { createdAt: 'asc' } }, { createdAt: 'asc' }, { id: 'asc' }],
      take: FNRH_SUBMIT_BATCH,
      select: { id: true, reservationId: true, guestId: true, operation: true },
    }),
  );
  for (const item of raw) {
    const parsed = rowSchema.safeParse(item);
    if (!parsed.success) continue;
    let outcome: RowOutcome;
    try {
      outcome = await processRow(tenantId, parsed.data, client, access.cred, now);
    } catch {
      // Linha `PROCESSING` deixada para trás volta à fila em 10 min. Só o código vai ao log.
      console.error(JSON.stringify({ event: 'fnrh.submit_failed', tenantId, code: 'UNEXPECTED' }));
      continue;
    }
    if (outcome === 'sent') result.sent += 1;
    else if (outcome === 'failed') result.failed += 1;
    else if (outcome === 'blocked') result.blocked += 1;
    else if (outcome === 'unauthorized') {
      result.unauthorized = true;
      break;
    }
  }
  return result;
}
