/**
 * LGPD: exportar e anonimizar os dados de um hóspede (spec Fase 5A §5.6 e Fase 5B §5.6), só com
 * `guests.export_delete` (Dono e Gerente).
 *
 * - Cada reserva tem o seu `Guest` principal e pode ter acompanhantes. A ação parte do hóspede
 *   da reserva aberta; `relatedGuests` lista os acompanhantes das reservas dele e outras
 *   reservas do hotel com o mesmo e-mail (sem caixa) ou o mesmo telefone (normalizado) como
 *   "possivelmente da mesma pessoa". Quem atende marca os que entram. O servidor só confia na
 *   lista para uma coisa: todo id precisa ser hóspede deste hotel.
 * - Exportar devolve os dados pessoais decifrados, reservas (como principal ou acompanhante),
 *   estadias, consumos (sem os estornados), pagamentos sem nada do provedor (id, QR, conta),
 *   dados sensíveis com o consentimento (auditados como `guest.sensitive_viewed`), as fotos
 *   de documento só como metadados, os avisos enviados (aviso, canal, status, datas e os quatro
 *   últimos dígitos, nunca o telefone nem os parâmetros) e as datas da autorização e da saída
 *   do WhatsApp. Audita `guest.exported`.
 * - Anonimizar é tudo ou nada, numa transação: se alguma reserva de um hóspede marcado
 *   (principal ou acompanhante) está `PENDING`, `CONFIRMED` ou `CHECKED_IN`, recusa e nada
 *   muda. Limpa os campos pessoais e da FNRH, troca o nome por "Hóspede anonimizado", grava
 *   `anonymizedAt`, apaga os dados sensíveis e os pré-check-ins, marca as fotos para o
 *   expurgo e, nos avisos do hóspede, apaga parâmetros, hash e final do telefone e cancela os da
 *   fila. Reservas, valores, pagamentos e auditoria ficam.
 * - A auditoria leva só contagens, nunca o dado.
 */
import { z } from 'zod';

import { fromDbDate, type LocalDate } from '@/lib/dates';
import { normalizeBrPhone } from '@/lib/phone';
import { recordAudit } from '@/modules/audit/audit';
import { InvalidTransitionError, lockReservation, mapped } from '@/modules/reservations/shared';
import type { MessageChannel, MessageStatus, ReservationStatus } from '@/generated/prisma/enums';
import { NotFoundError } from '@/server/auth/errors';
import { requireMembership } from '@/server/auth/session';
import { withTenant, type TenantTx } from '@/server/db/tenant';
import { openSecret } from '@/server/security/secrets';

import { GuestAnonymizedError } from './ficha';
import {
  guestReservationLinks,
  reservationGuests,
  type GuestReservationLink,
} from './reservation-guests';
import { readSensitive, type SensitiveConsentBy } from './sensitive';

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
  /**
   * `COMPANION`: hóspede de uma reserva deste hóspede (a aberta incluída); `CONTACT`: outra
   * reserva com o mesmo e-mail ou telefone, "possivelmente da mesma pessoa".
   */
  relation: 'COMPANION' | 'CONTACT';
  /** Nome do acompanhante, para a lista (null nos de contato: a lista mostra a reserva). */
  name: string | null;
  reservationCode: string;
  /** Primeira entrada da reserva (null: reserva sem estadia). */
  checkIn: LocalDate | null;
  status: ReservationStatus;
  /**
   * Códigos das reservas ainda ativas em que este hóspede está, como principal ou acompanhante
   * (não só a da linha): marcá-lo trava a anonimização, como no servidor.
   */
  activeCodes: string[];
}

/**
 * Quem pode ser marcado junto com o hóspede da reserva `reservationId`: os acompanhantes de
 * todas as reservas dele (Fase 5B §5.2.1) e outras reservas do hotel com o mesmo e-mail (sem
 * caixa) ou o mesmo telefone. Um item por hóspede (acompanhante vence contato). Hóspedes já
 * anonimizados não aparecem.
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

    // Acompanhantes: os hóspedes de cada reserva deste hóspede, pelo helper único.
    const own = await guestReservationLinks(tx, tenantId, [id]);
    const companions: (GuestReservationLink & { relation: RelatedGuest['relation'] })[] = [];
    for (const rid of unique([reservationId, ...own.map((link) => link.reservationId)])) {
      for (const row of await reservationGuests(tx, tenantId, rid)) {
        if (row.guestId !== id) {
          companions.push({ guestId: row.guestId, reservationId: rid, relation: 'COMPANION' });
        }
      }
    }

    const contacts: (GuestReservationLink & { relation: RelatedGuest['relation'] })[] = [];
    const phones = phone ? unique([phone, normalizeBrPhone(phone) ?? phone]) : [];
    if (email || phones.length > 0) {
      // `lower(email) = lower($1)` ao pé da letra: o `mode: 'insensitive'` do Prisma vira ILIKE,
      // em que `_` e `%` do e-mail seriam curingas.
      const matches = await tx.$queryRaw<{ id: string }[]>`
        select id from guest
         where tenant_id = ${tenantId}::uuid
           and id <> ${id}::uuid
           and anonymized_at is null
           and ((${email}::text is not null and lower(email) = lower(${email}::text))
                or phone = any(${phones}::text[]))`;
      const links = await guestReservationLinks(
        tx,
        tenantId,
        matches.map((m) => m.id),
      );
      contacts.push(...links.map((link) => ({ ...link, relation: 'CONTACT' as const })));
    }

    const byGuest = new Map<string, (typeof companions)[number]>();
    for (const item of [...companions, ...contacts]) {
      if (!byGuest.has(item.guestId)) byGuest.set(item.guestId, item);
    }
    if (byGuest.size === 0) return [];
    const guests = await tx.guest.findMany({
      where: { tenantId, id: { in: [...byGuest.keys()] }, anonymizedAt: null },
      select: { id: true, name: true },
    });
    const names = new Map(guests.map((g) => [g.id, g.name]));
    const reservations = await tx.reservation.findMany({
      where: { tenantId, id: { in: unique([...byGuest.values()].map((i) => i.reservationId)) } },
      select: {
        id: true,
        code: true,
        status: true,
        createdAt: true,
        stays: { orderBy: { checkIn: 'asc' }, take: 1, select: { checkIn: true } },
      },
    });
    const byId = new Map(reservations.map((row) => [row.id, row]));
    // As reservas ativas de cada um, pelas mesmas ligações que a anonimização trava.
    const allLinks = await guestReservationLinks(tx, tenantId, [...names.keys()]);
    const active = await tx.reservation.findMany({
      where: {
        tenantId,
        id: { in: unique(allLinks.map((link) => link.reservationId)) },
        status: { in: [...ACTIVE] },
      },
      select: { id: true, code: true },
    });
    const activeCode = new Map(active.map((row) => [row.id, row.code]));
    const activeCodesOf = (guestId: string) =>
      unique(
        allLinks
          .filter((link) => link.guestId === guestId && activeCode.has(link.reservationId))
          .map((link) => activeCode.get(link.reservationId)!),
      ).sort();
    return [...byGuest.values()]
      .filter((item) => names.has(item.guestId) && byId.has(item.reservationId))
      .map((item) => ({ item, row: byId.get(item.reservationId)! }))
      .sort(
        (a, b) =>
          Number(b.item.relation === 'COMPANION') - Number(a.item.relation === 'COMPANION') ||
          b.row.createdAt.getTime() - a.row.createdAt.getTime(),
      )
      .slice(0, MAX_GUESTS)
      .map(({ item, row }) => ({
        guestId: item.guestId,
        relation: item.relation,
        name: item.relation === 'COMPANION' ? names.get(item.guestId)! : null,
        reservationCode: row.code,
        checkIn: row.stays[0] ? fromDbDate(row.stays[0].checkIn) : null,
        status: row.status,
        activeCodes: activeCodesOf(item.guestId),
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
      /** Autorização de avisos pelo WhatsApp e a saída pela ficha (Fase 5B §5.5.2). */
      whatsapp: {
        optInAt: string | null;
        optInVersion: string | null;
        optInSource: string | null;
        optOutAt: string | null;
      };
    };
    /** Raça e deficiência decifradas, com o consentimento (null: nada informado). */
    sensitive: {
      race: string | null;
      disability: string | null;
      disabilityType: string | null;
      consentVersion: string;
      consentAt: string;
      consentedBy: SensitiveConsentBy;
    } | null;
    /**
     * Avisos ao hóspede (Fase 5B §5.6): só o registro, com os quatro últimos dígitos do número;
     * nunca o telefone, o hash de busca nem os parâmetros do template.
     */
    messages: {
      template: string;
      channel: MessageChannel;
      status: MessageStatus;
      createdAt: string;
      sentAt: string | null;
      deliveredAt: string | null;
      readAt: string | null;
      toLast4: string | null;
    }[];
    /** Fotos de documento só como registro: nunca o arquivo nem a chave do storage. */
    documents: {
      kind: string;
      mime: string;
      sizeBytes: number;
      sha256: string | null;
      createdAt: string;
      deletedAt: string | null;
    }[];
    reservations: {
      code: string;
      /** O hóspede é o principal da reserva (senão, acompanhante). */
      primary: boolean;
      /** Os outros hóspedes desta reserva que estão nesta mesma exportação (os marcados). */
      companions: { name: string }[];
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
  actorUserId: string | null,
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
      id: true,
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
      whatsappOptInAt: true,
      whatsappOptInVersion: true,
      whatsappOptInSource: true,
      whatsappOptOutAt: true,
    },
  });
  if (guests.length !== ids.length) throw new NotFoundError();

  // Reservas de cada hóspede: como principal ou como acompanhante (Fase 5B §5.2.1).
  const links = await guestReservationLinks(tx, tenantId, ids);
  const reservations = await tx.reservation.findMany({
    where: { tenantId, id: { in: unique(links.map((link) => link.reservationId)) } },
    orderBy: { createdAt: 'asc' },
    select: {
      id: true,
      guestId: true,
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
  });
  const names = new Map(guests.map((g) => [g.id, g.name]));
  const guestsOf = (reservationId: string) =>
    links.filter((link) => link.reservationId === reservationId).map((link) => link.guestId);
  const reservationsOf = (guestId: string) => {
    const mine = new Set(
      links.filter((link) => link.guestId === guestId).map((link) => link.reservationId),
    );
    return reservations.filter((r) => mine.has(r.id));
  };

  const documents = await tx.guestDocument.findMany({
    where: { tenantId, guestId: { in: [...ids] } },
    orderBy: { createdAt: 'asc' },
    select: {
      guestId: true,
      kind: true,
      mime: true,
      sizeBytes: true,
      sha256: true,
      createdAt: true,
      deletedAt: true,
    },
  });

  const messages = await tx.messageLog.findMany({
    where: { tenantId, guestId: { in: [...ids] } },
    orderBy: [{ createdAt: 'asc' }, { id: 'asc' }],
    select: {
      guestId: true,
      template: true,
      channel: true,
      status: true,
      createdAt: true,
      sentAt: true,
      deliveredAt: true,
      readAt: true,
      toLast4: true,
    },
  });

  // Dados sensíveis: cada leitura fica auditada como no "Mostrar" da ficha (§5.6).
  const sensitive = new Map<string, GuestExport['guests'][number]['sensitive']>();
  for (const g of guests) {
    let view: Awaited<ReturnType<typeof readSensitive>> = null;
    try {
      view = await readSensitive(tx, tenantId, g.id);
    } catch {
      // Selo ilegível (chave trocada): sai como não informado, sem derrubar a exportação.
      view = null;
    }
    if (!view) continue;
    await recordAudit(tx, {
      actorUserId,
      action: 'guest.sensitive_viewed',
      entity: 'guest',
      entityId: g.id,
      metadata: { guestId: g.id, reason: 'EXPORT' },
    });
    sensitive.set(g.id, {
      race: view.race,
      disability: view.disability,
      disabilityType: view.disabilityType,
      consentVersion: view.consentVersion,
      consentAt: view.consentAt.toISOString(),
      consentedBy: view.consentedBy,
    });
  }

  return {
    exportedAt: now.toISOString(),
    hotel: { name: tenant.name, timezone: tenant.timezone },
    guests: guests.map((g) => {
      const own = reservationsOf(g.id);
      return {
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
          precheckins: own.flatMap((r) =>
            r.preCheckins.map((p) => ({
              reservationCode: r.code,
              version: p.consentVersion,
              submittedAt: iso(p.submittedAt),
            })),
          ),
          whatsapp: {
            optInAt: iso(g.whatsappOptInAt),
            optInVersion: g.whatsappOptInVersion,
            optInSource: g.whatsappOptInSource,
            optOutAt: iso(g.whatsappOptOutAt),
          },
        },
        sensitive: sensitive.get(g.id) ?? null,
        messages: messages
          .filter((m) => m.guestId === g.id)
          .map((m) => ({
            template: m.template,
            channel: m.channel,
            status: m.status,
            createdAt: m.createdAt.toISOString(),
            sentAt: iso(m.sentAt),
            deliveredAt: iso(m.deliveredAt),
            readAt: iso(m.readAt),
            toLast4: m.toLast4,
          })),
        documents: documents
          .filter((d) => d.guestId === g.id)
          .map((d) => ({
            kind: d.kind,
            mime: d.mime,
            sizeBytes: d.sizeBytes,
            sha256: d.sha256,
            createdAt: d.createdAt.toISOString(),
            deletedAt: iso(d.deletedAt),
          })),
        reservations: own.map((r) => ({
          code: r.code,
          primary: r.guestId === g.id,
          companions: guestsOf(r.id)
            .filter((id) => id !== g.id)
            .map((id) => ({ name: names.get(id)! })),
          status: r.status,
          channel: r.channel,
          createdAt: r.createdAt.toISOString(),
          total: r.total,
          notes: r.notes,
          travelReason: r.travelReason,
          transportMode: r.transportMode,
          stays: r.stays.map((st) => ({
            roomName: st.room.name,
            checkIn: fromDbDate(st.checkIn),
            checkOut: fromDbDate(st.checkOut),
            adults: st.adults,
            children: st.children,
            total: st.total,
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
      };
    }),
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
  const data = await buildExport(tx, tenantId, userId, ids, now);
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
      whatsappOptOutAt: null,
      name: ANONYMIZED_NAME,
      anonymizedAt: now,
    },
  });
}

/** As reservas em que algum hóspede de `ids` está, como principal ou acompanhante (por id). */
async function affectedReservationIds(
  tx: TenantTx,
  tenantId: string,
  ids: readonly string[],
): Promise<string[]> {
  const links = await guestReservationLinks(tx, tenantId, ids);
  return unique(links.map((link) => link.reservationId)).sort();
}

export type AnonymizeReason = 'MANUAL' | 'RETENTION';

export interface AnonymizeCoreOptions {
  /** null: o job de retenção. */
  actorUserId: string | null;
  reason: AnonymizeReason;
  now: Date;
}

/**
 * O núcleo da anonimização, sem sessão (Fase 5B §5.6): usado por `anonymizeGuests`, depois das
 * checagens e das travas, e pelo job `guests.retention`. Quem chama garante que nenhuma reserva
 * afetada está ativa. As reservas afetadas são as dos hóspedes marcados como principal ou como
 * acompanhante (`guestReservationLinks`). Para cada hóspede: limpa os dados pessoais, apaga os
 * dados sensíveis e marca as fotos de documento `ANONYMIZED` (o `documents.purge` apaga os
 * arquivos). Também marca as fotos soltas do pré-check-in das reservas afetadas (sem hóspede,
 * antes de o `pre_checkin` ser apagado: a FK vira null). Nos avisos do hóspede, cancela os da
 * fila (`last_error = 'ANONYMIZED'`) e apaga parâmetros, `to_lookup` e `to_last4` de todos (a
 * linha fica, sem dado pessoal, como registro do envio). Audita `guest.anonymized` só com
 * contagens e o motivo.
 */
export async function anonymizeGuestsCore(
  tx: TenantTx,
  tenantId: string,
  guestIds: readonly string[],
  opts: AnonymizeCoreOptions,
): Promise<{ guests: number; reservations: number }> {
  const ids = unique(guestIds);
  if (ids.length === 0) return { guests: 0, reservations: 0 };
  const reservationIds = await affectedReservationIds(tx, tenantId, ids);

  const pending = await tx.guest.findMany({
    where: { tenantId, id: { in: ids }, anonymizedAt: null },
    select: { id: true },
    orderBy: { id: 'asc' },
  });
  for (const { id } of pending) await clearGuestPersonalData(tx, tenantId, id, opts.now);
  await tx.guestSensitive.deleteMany({ where: { tenantId, guestId: { in: ids } } });
  const documents = await tx.guestDocument.updateMany({
    where: {
      tenantId,
      deletedAt: null,
      OR: [{ guestId: { in: ids } }, { guestId: null, reservationId: { in: reservationIds } }],
    },
    data: { deletedAt: opts.now, deleteReason: 'ANONYMIZED' },
  });
  // Avisos do hóspede: os da fila não saem mais; todos perdem parâmetros e o rastro do número.
  await tx.messageLog.updateMany({
    where: { tenantId, guestId: { in: ids }, status: 'QUEUED' },
    data: { status: 'CANCELLED', lastError: 'ANONYMIZED' },
  });
  const messages = await tx.messageLog.updateMany({
    where: { tenantId, guestId: { in: ids } },
    data: { paramsEnc: null, toLookup: null, toLast4: null },
  });
  await tx.reservation.updateMany({
    where: { tenantId, id: { in: reservationIds } },
    // Observações da reserva podem ter dado pessoal; o link público da reserva deixa de valer.
    data: { travelReason: null, transportMode: null, notes: null, publicToken: null },
  });
  const preCheckins = await tx.preCheckin.deleteMany({
    where: { tenantId, reservationId: { in: reservationIds } },
  });
  await recordAudit(tx, {
    actorUserId: opts.actorUserId,
    action: 'guest.anonymized',
    entity: 'guest',
    entityId: ids[0],
    metadata: {
      guests: pending.length,
      reservations: reservationIds.length,
      preCheckins: preCheckins.count,
      documents: documents.count,
      messages: messages.count,
      reason: opts.reason,
    },
  });
  return { guests: pending.length, reservations: reservationIds.length };
}

/**
 * Anonimiza o hóspede da reserva e os marcados (`guestIds`). `confirmName` precisa ser o nome
 * do hóspede da reserva (sem caixa, espaços nas pontas não contam). Tudo ou nada: se alguma
 * reserva afetada (de um marcado como principal ou como acompanhante) está ativa, recusa.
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

      // Trava as reservas afetadas (as mesmas que o núcleo vai tocar): uma reserva expirada não
      // volta a valer no meio, e um acompanhante de reserva em curso é recusado como o principal.
      const affected = await affectedReservationIds(tx, tenantId, ids);
      const reservations = await tx.$queryRaw<
        { id: string; code: string; status: ReservationStatus }[]
      >`
        select id, code, status::text as status from reservation
         where tenant_id = ${tenantId}::uuid and id = any(${affected}::uuid[])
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

      const result = await anonymizeGuestsCore(tx, tenantId, ids, {
        actorUserId: userId,
        reason: 'MANUAL',
        now,
      });
      return { guests: result.guests };
    }),
  );
}
