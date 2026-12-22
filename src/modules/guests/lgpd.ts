/**
 * LGPD: exportar e anonimizar os dados de um hóspede (spec Fase 5A §5.6), só com
 * `guests.export_delete` (Dono e Gerente).
 *
 * - Cada reserva tem o seu `Guest`. A ação parte do hóspede da reserva aberta; `relatedGuests`
 *   lista outras reservas do hotel com o mesmo e-mail (sem caixa) ou o mesmo telefone
 *   (normalizado) como "possivelmente da mesma pessoa". Quem atende marca as que são dela. O
 *   servidor só confia na lista para uma coisa: todo id precisa ser hóspede deste hotel.
 * - Exportar devolve os dados pessoais decifrados, reservas, estadias, consumos (sem os
 *   estornados) e pagamentos sem nada do provedor (id, QR, conta). Audita `guest.exported`.
 * - Anonimizar é tudo ou nada, numa transação: se algum hóspede marcado tem reserva
 *   `PENDING`, `CONFIRMED` ou `CHECKED_IN`, recusa e nada muda. Limpa os campos pessoais e da
 *   FNRH, troca o nome por "Hóspede anonimizado", grava `anonymizedAt` e apaga os
 *   pré-check-ins. Reservas, valores, pagamentos e auditoria ficam.
 * - A auditoria leva só contagens, nunca o dado.
 */
import { z } from 'zod';

import { fromDbDate, type LocalDate } from '@/lib/dates';
import { normalizeBrPhone } from '@/lib/phone';
import { recordAudit } from '@/modules/audit/audit';
import { InvalidTransitionError, lockReservation, mapped } from '@/modules/reservations/shared';
import type { ReservationStatus } from '@/generated/prisma/enums';
import { NotFoundError } from '@/server/auth/errors';
import { requireMembership } from '@/server/auth/session';
import { withTenant, type TenantTx } from '@/server/db/tenant';
import { openSecret } from '@/server/security/secrets';

import { GuestAnonymizedError } from './ficha';

export const ANONYMIZED_NAME = 'Hóspede anonimizado';

/** Reserva que ainda vai acontecer ou está em curso: os dados ainda são necessários. */
const ACTIVE: readonly ReservationStatus[] = ['PENDING', 'CONFIRMED', 'CHECKED_IN'];

const CODE = /^[A-Z0-9]{6}$/;
/** Um pedido atende uma pessoa: dezenas de reservas já é muito. */
const MAX_GUESTS = 50;

const guestIdsSchema = z.array(z.uuid()).max(MAX_GUESTS);

/** O nome digitado na confirmação não é o do hóspede da reserva. */
export class ConfirmNameError extends Error {
  constructor() {
    super('O nome digitado não confere com o do hóspede. Digite o nome como aparece na reserva.');
    this.name = 'ConfirmNameError';
  }
}

/** "  ana   LIMA " → "ana lima". */
function sameName(a: string, b: string): boolean {
  const norm = (s: string) => s.trim().replace(/\s+/g, ' ').toLocaleLowerCase('pt-BR');
  return norm(a) === norm(b);
}

function unique(ids: readonly string[]): string[] {
  return [...new Set(ids)];
}

/** Todo id precisa ser hóspede deste hotel; senão, 404 (sem dizer qual). */
async function assertGuestsOfTenant(tx: TenantTx, tenantId: string, ids: readonly string[]) {
  const count = await tx.guest.count({ where: { tenantId, id: { in: [...ids] } } });
  if (count !== ids.length) throw new NotFoundError();
}

export interface RelatedGuest {
  guestId: string;
  reservationCode: string;
  /** Primeira entrada da reserva (null: reserva sem estadia). */
  checkIn: LocalDate | null;
  status: ReservationStatus;
}

/**
 * Outras reservas do hotel com o mesmo e-mail (sem caixa) ou o mesmo telefone do hóspede da
 * reserva `reservationId`. Hóspedes já anonimizados não aparecem (não têm mais contato).
 */
export async function relatedGuests(
  headers: Headers,
  tenantSlug: string,
  reservationId: string,
): Promise<RelatedGuest[]> {
  const { tenantId } = await requireMembership(headers, tenantSlug, 'guests.export_delete');
  if (!z.uuid().safeParse(reservationId).success) throw new NotFoundError();
  return withTenant(tenantId, async (tx) => {
    const r = await tx.reservation.findFirst({
      where: { tenantId, id: reservationId },
      select: { guest: { select: { id: true, email: true, phone: true } } },
    });
    if (!r) throw new NotFoundError();
    const { id, email, phone } = r.guest;
    const phones = phone ? unique([phone, normalizeBrPhone(phone) ?? phone]) : [];
    if (!email && phones.length === 0) return [];
    // `lower(email) = lower($1)` ao pé da letra: o `mode: 'insensitive'` do Prisma vira ILIKE,
    // em que `_` e `%` do e-mail seriam curingas.
    const matches = await tx.$queryRaw<{ id: string }[]>`
      select id from guest
       where tenant_id = ${tenantId}::uuid
         and id <> ${id}::uuid
         and anonymized_at is null
         and ((${email}::text is not null and lower(email) = lower(${email}::text))
              or phone = any(${phones}::text[]))`;
    if (matches.length === 0) return [];
    const rows = await tx.reservation.findMany({
      where: { tenantId, guestId: { in: matches.map((m) => m.id) } },
      select: {
        code: true,
        status: true,
        guestId: true,
        stays: { orderBy: { checkIn: 'asc' }, take: 1, select: { checkIn: true } },
      },
      orderBy: { createdAt: 'desc' },
      take: MAX_GUESTS,
    });
    return rows.map((row) => ({
      guestId: row.guestId,
      reservationCode: row.code,
      checkIn: row.stays[0] ? fromDbDate(row.stays[0].checkIn) : null,
      status: row.status,
    }));
  });
}

/** Documento cifrado → texto; ilegível (chave trocada) vira null em vez de derrubar o export. */
function open(sealed: string | null): string | null {
  if (!sealed) return null;
  try {
    return openSecret(sealed);
  } catch {
    return null;
  }
}

export interface GuestExport {
  exportedAt: string;
  hotel: { name: string; timezone: string };
  guests: {
    personal: {
      name: string;
      socialName: string | null;
      phone: string | null;
      email: string | null;
      notes: string | null;
      birthDate: LocalDate | null;
      gender: string | null;
      nationalityType: string | null;
      nationalityCountry: string | null;
      residenceCountry: string | null;
      cpf: string | null;
      documentType: string | null;
      documentNumber: string | null;
      guardianDocument: string | null;
      zipCode: string | null;
      street: string | null;
      number: string | null;
      complement: string | null;
      district: string | null;
      cityCode: string | null;
      cityName: string | null;
      state: string | null;
      createdAt: string;
      anonymizedAt: string | null;
    };
    consent: {
      version: string | null;
      at: string | null;
      precheckins: {
        reservationCode: string;
        version: string | null;
        submittedAt: string | null;
      }[];
    };
    reservations: {
      code: string;
      status: ReservationStatus;
      channel: string;
      createdAt: string;
      total: number;
      notes: string | null;
      travelReason: string | null;
      transportMode: string | null;
      stays: {
        roomName: string;
        checkIn: LocalDate;
        checkOut: LocalDate;
        adults: number;
        children: number;
        total: number;
      }[];
      charges: {
        description: string;
        quantity: number;
        unitPrice: number;
        amount: number;
        createdAt: string;
      }[];
      payments: {
        kind: string;
        method: string;
        amount: number;
        status: string;
        approvedAt: string | null;
      }[];
    }[];
  }[];
}

const iso = (d: Date | null) => (d ? d.toISOString() : null);

async function buildExport(
  tx: TenantTx,
  tenantId: string,
  ids: readonly string[],
  now: Date,
): Promise<GuestExport> {
  const tenant = await tx.tenant.findUniqueOrThrow({
    where: { id: tenantId },
    select: { name: true, timezone: true },
  });
  const guests = await tx.guest.findMany({
    where: { tenantId, id: { in: [...ids] } },
    orderBy: { createdAt: 'asc' },
    select: {
      name: true,
      socialName: true,
      phone: true,
      email: true,
      notes: true,
      birthDate: true,
      gender: true,
      nationalityType: true,
      nationalityCountry: true,
      residenceCountry: true,
      cpfEnc: true,
      documentType: true,
      documentNumberEnc: true,
      guardianDocumentEnc: true,
      zipCode: true,
      street: true,
      number: true,
      complement: true,
      district: true,
      cityCode: true,
      cityName: true,
      state: true,
      createdAt: true,
      anonymizedAt: true,
      consentVersion: true,
      consentAt: true,
      reservations: {
        orderBy: { createdAt: 'asc' },
        select: {
          code: true,
          status: true,
          channel: true,
          createdAt: true,
          total: true,
          notes: true,
          travelReason: true,
          transportMode: true,
          stays: {
            orderBy: { checkIn: 'asc' },
            select: {
              checkIn: true,
              checkOut: true,
              adults: true,
              children: true,
              total: true,
              room: { select: { name: true } },
            },
          },
          folioItems: {
            where: { voidedAt: null },
            orderBy: { createdAt: 'asc' },
            select: {
              description: true,
              quantity: true,
              unitPrice: true,
              amount: true,
              createdAt: true,
            },
          },
          // Só o que é do hóspede: nada do provedor (id, QR, conta, erros).
          payments: {
            orderBy: { createdAt: 'asc' },
            select: { kind: true, method: true, amount: true, status: true, approvedAt: true },
          },
          preCheckins: { select: { consentVersion: true, submittedAt: true } },
        },
      },
    },
  });
  if (guests.length !== ids.length) throw new NotFoundError();

  return {
    exportedAt: now.toISOString(),
    hotel: { name: tenant.name, timezone: tenant.timezone },
    guests: guests.map((g) => ({
      personal: {
        name: g.name,
        socialName: g.socialName,
        phone: g.phone,
        email: g.email,
        notes: g.notes,
        birthDate: g.birthDate ? fromDbDate(g.birthDate) : null,
        gender: g.gender,
        nationalityType: g.nationalityType,
        nationalityCountry: g.nationalityCountry,
        residenceCountry: g.residenceCountry,
        cpf: open(g.cpfEnc),
        documentType: g.documentType,
        documentNumber: open(g.documentNumberEnc),
        guardianDocument: open(g.guardianDocumentEnc),
        zipCode: g.zipCode,
        street: g.street,
        number: g.number,
        complement: g.complement,
        district: g.district,
        cityCode: g.cityCode,
        cityName: g.cityName,
        state: g.state,
        createdAt: g.createdAt.toISOString(),
        anonymizedAt: iso(g.anonymizedAt),
      },
      consent: {
        version: g.consentVersion,
        at: iso(g.consentAt),
        precheckins: g.reservations.flatMap((r) =>
          r.preCheckins.map((p) => ({
            reservationCode: r.code,
            version: p.consentVersion,
            submittedAt: iso(p.submittedAt),
          })),
        ),
      },
      reservations: g.reservations.map((r) => ({
        code: r.code,
        status: r.status,
        channel: r.channel,
        createdAt: r.createdAt.toISOString(),
        total: r.total,
        notes: r.notes,
        travelReason: r.travelReason,
        transportMode: r.transportMode,
        stays: r.stays.map((s) => ({
          roomName: s.room.name,
          checkIn: fromDbDate(s.checkIn),
          checkOut: fromDbDate(s.checkOut),
          adults: s.adults,
          children: s.children,
          total: s.total,
        })),
        charges: r.folioItems.map((i) => ({
          description: i.description,
          quantity: i.quantity,
          unitPrice: i.unitPrice,
          amount: i.amount,
          createdAt: i.createdAt.toISOString(),
        })),
        payments: r.payments.map((p) => ({
          kind: p.kind,
          method: p.method,
          amount: p.amount,
          status: p.status,
          approvedAt: iso(p.approvedAt),
        })),
      })),
    })),
  };
}

export type ExportFormat = 'json' | 'print';

async function exportIn(
  tx: TenantTx,
  tenantId: string,
  userId: string,
  ids: readonly string[],
  now: Date,
  format: ExportFormat,
): Promise<GuestExport> {
  const data = await buildExport(tx, tenantId, ids, now);
  await recordAudit(tx, {
    actorUserId: userId,
    action: 'guest.exported',
    entity: 'guest',
    entityId: ids[0],
    metadata: {
      guests: data.guests.length,
      reservations: data.guests.reduce((n, g) => n + g.reservations.length, 0),
      format,
    },
  });
  return data;
}

/** Exporta os hóspedes `guestIds` (todos deste hotel, senão 404). Audita `guest.exported`. */
export async function exportGuests(
  headers: Headers,
  tenantSlug: string,
  rawGuestIds: readonly string[],
  now: Date = new Date(),
  { format = 'json' }: { format?: ExportFormat } = {},
): Promise<GuestExport> {
  const { tenantId, userId } = await requireMembership(headers, tenantSlug, 'guests.export_delete');
  const parsed = guestIdsSchema.min(1).safeParse(rawGuestIds);
  if (!parsed.success) throw new NotFoundError();
  const ids = unique(parsed.data);
  return withTenant(tenantId, (tx) => exportIn(tx, tenantId, userId, ids, now, format));
}

/**
 * Exporta o hóspede da reserva `code` mais os marcados (`extraGuestIds`), para a rota do JSON
 * e a página de impressão. Código ou id desconhecido (ou de outro hotel) → `NotFoundError`.
 */
export async function exportReservationGuests(
  headers: Headers,
  tenantSlug: string,
  rawCode: string,
  extraGuestIds: readonly string[],
  now: Date = new Date(),
  { format = 'json' }: { format?: ExportFormat } = {},
): Promise<{ code: string; data: GuestExport }> {
  const { tenantId, userId } = await requireMembership(headers, tenantSlug, 'guests.export_delete');
  const code = rawCode.trim().toUpperCase();
  const extra = guestIdsSchema.safeParse(extraGuestIds);
  if (!CODE.test(code) || !extra.success) throw new NotFoundError();
  return withTenant(tenantId, async (tx) => {
    const r = await tx.reservation.findFirst({
      where: { tenantId, code },
      select: { guestId: true },
    });
    if (!r) throw new NotFoundError();
    const ids = unique([r.guestId, ...extra.data]);
    return { code, data: await exportIn(tx, tenantId, userId, ids, now, format) };
  });
}

const anonymizeInput = z.object({
  reservationId: z.uuid(),
  guestIds: guestIdsSchema,
  confirmName: z.string().max(200),
});

export type AnonymizeInput = z.input<typeof anonymizeInput>;

/** Colunas pessoais do hóspede (dados de contato, notas, documentos e a ficha FNRH). */
const CLEARED_GUEST_FIELDS = {
  phone: null,
  email: null,
  notes: null,
  cpfEnc: null,
  socialName: null,
  nationalityType: null,
  nationalityCountry: null,
  residenceCountry: null,
  gender: null,
  birthDate: null,
  documentType: null,
  documentNumberEnc: null,
  zipCode: null,
  street: null,
  number: null,
  complement: null,
  district: null,
  cityCode: null,
  cityName: null,
  state: null,
  guardianDocumentEnc: null,
} as const;

/**
 * Limpa os dados pessoais de um hóspede: os campos de `CLEARED_GUEST_FIELDS`, os hashes de busca
 * e a autorização do WhatsApp; troca o nome por "Hóspede anonimizado" e grava `anonymizedAt`.
 * Hóspede já anonimizado fica como está. Usado pela anonimização (LGPD) e ao remover um
 * acompanhante da reserva. Não audita: quem chama audita.
 */
export async function clearGuestPersonalData(
  tx: TenantTx,
  tenantId: string,
  guestId: string,
  now: Date,
): Promise<void> {
  await tx.guest.updateMany({
    where: { tenantId, id: guestId, anonymizedAt: null },
    data: {
      ...CLEARED_GUEST_FIELDS,
      cpfLookup: null,
      passportLookup: null,
      phoneLookup: null,
      whatsappOptInAt: null,
      whatsappOptInVersion: null,
      whatsappOptInSource: null,
      name: ANONYMIZED_NAME,
      anonymizedAt: now,
    },
  });
}

/**
 * Anonimiza o hóspede da reserva e os marcados (`guestIds`). `confirmName` precisa ser o nome
 * do hóspede da reserva (sem caixa, espaços nas pontas não contam). Tudo ou nada.
 */
export async function anonymizeGuests(
  headers: Headers,
  tenantSlug: string,
  rawInput: AnonymizeInput,
  now: Date = new Date(),
): Promise<{ guests: number }> {
  const { tenantId, userId } = await requireMembership(headers, tenantSlug, 'guests.export_delete');
  const parsed = anonymizeInput.safeParse(rawInput);
  if (!parsed.success) throw new NotFoundError();
  const { reservationId, guestIds, confirmName } = parsed.data;

  return mapped(() =>
    withTenant(tenantId, async (tx) => {
      await lockReservation(tx, tenantId, reservationId);
      const r = await tx.reservation.findUniqueOrThrow({
        where: { tenantId_id: { tenantId, id: reservationId } },
        select: { guest: { select: { id: true, name: true, anonymizedAt: true } } },
      });
      if (r.guest.anonymizedAt) throw new GuestAnonymizedError();
      if (!sameName(confirmName, r.guest.name)) throw new ConfirmNameError();

      const ids = unique([r.guest.id, ...guestIds]);
      await assertGuestsOfTenant(tx, tenantId, ids);

      // Trava as reservas dos marcados: uma reserva expirada não volta a valer no meio.
      const reservations = await tx.$queryRaw<
        { id: string; code: string; status: ReservationStatus }[]
      >`
        select id, code, status::text as status from reservation
         where tenant_id = ${tenantId}::uuid and guest_id = any(${ids}::uuid[])
         order by id
           for update`;
      const active = reservations.find((row) => ACTIVE.includes(row.status));
      if (active) {
        throw new InvalidTransitionError(
          active.status,
          null,
          `A reserva ${active.code} ainda está ativa. Só dá para anonimizar depois da saída ou do cancelamento: nada foi apagado.`,
        );
      }

      const reservationIds = reservations.map((row) => row.id);
      const pending = await tx.guest.findMany({
        where: { tenantId, id: { in: ids }, anonymizedAt: null },
        select: { id: true },
        orderBy: { id: 'asc' },
      });
      for (const { id } of pending) await clearGuestPersonalData(tx, tenantId, id, now);
      const updated = { count: pending.length };
      await tx.reservation.updateMany({
        where: { tenantId, id: { in: reservationIds } },
        // Observações da reserva podem ter dado pessoal; o link público da reserva deixa de valer.
        data: { travelReason: null, transportMode: null, notes: null, publicToken: null },
      });
      const preCheckins = await tx.preCheckin.deleteMany({
        where: { tenantId, reservationId: { in: reservationIds } },
      });
      await recordAudit(tx, {
        actorUserId: userId,
        action: 'guest.anonymized',
        entity: 'guest',
        entityId: r.guest.id,
        metadata: {
          guests: updated.count,
          reservations: reservationIds.length,
          preCheckins: preCheckins.count,
        },
      });
      return { guests: updated.count };
    }),
  );
}
