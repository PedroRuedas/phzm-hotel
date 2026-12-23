/**
 * Calendários de um quarto físico (D10): os externos que ele importa (Booking, Airbnb...) e
 * os links `.ics` que ele publica, um por canal de destino (sem eco: o link "para o Booking"
 * não traz o que veio do Booking).
 *
 * Quem tem `reservations.write` vê; quem tem `settings.manage` cadastra, remove e gera link.
 * A URL importada é um segredo: fica cifrada, e a tela, a auditoria e os logs só veem o host.
 */
import { createHash, randomBytes } from 'node:crypto';

import { z } from 'zod';

import { publicUrl } from '@/config/public-url';
import type { IcalChannel } from '@/generated/prisma/enums';
import { recordAudit } from '@/modules/audit/audit';
import { isPanelLocked } from '@/modules/billing/gates';
import { release } from '@/modules/reservations/occupancy';
import { NotFoundError } from '@/server/auth/errors';
import { can } from '@/server/auth/permissions';
import { requireMembership } from '@/server/auth/session';
import { withTenant, type TenantTx } from '@/server/db/tenant';
import { openSecret, sealSecret } from '@/server/security/secrets';

import { normalizeIcalUrl } from './fetch';

export const ICAL_CHANNELS = ['BOOKING', 'AIRBNB', 'OTHER'] as const satisfies IcalChannel[];

/** Sem sucesso há mais que isto: "calendário desatualizado" (D10). */
export const STALE_AFTER_MS = 2 * 3600_000;

export class IcalFeedExistsError extends Error {
  readonly code = 'ICAL_FEED_EXISTS' as const;
  constructor() {
    super('Este calendário já está cadastrado neste quarto.');
    this.name = 'IcalFeedExistsError';
  }
}

export class EncryptionNotConfiguredError extends Error {
  readonly code = 'ENCRYPTION_NOT_CONFIGURED' as const;
  constructor() {
    super(
      'Falta configurar a chave de cifra do servidor (PAYMENTS_ENCRYPTION_KEY) para guardar calendários.',
    );
    this.name = 'EncryptionNotConfiguredError';
  }
}

export interface RoomCalendarFeed {
  id: string;
  channel: IcalChannel;
  host: string;
  lastSyncAt: Date | null;
  lastSuccessAt: Date | null;
  lastError: string | null;
  stale: boolean;
}

export interface RoomCalendars {
  room: { id: string; name: string };
  feeds: RoomCalendarFeed[];
  exports: Array<{ channel: IcalChannel; url: string }>;
  canManage: boolean;
  encryptionReady: boolean;
}

/** Chave de cifra presente e válida (32 bytes). */
export function encryptionReady(): boolean {
  const raw = process.env.PAYMENTS_ENCRYPTION_KEY?.trim();
  return Boolean(raw) && Buffer.from(raw!, 'base64').length === 32;
}

/** SHA-256 (hex) do token do link público: é o que a rota procura. */
export function exportTokenHash(token: string): string {
  return createHash('sha256').update(token).digest('hex');
}

function exportUrl(token: string): string {
  return publicUrl(`/ical/${token}.ics`);
}

function newToken(): string {
  return randomBytes(32).toString('base64url');
}

/**
 * Desatualizado: há mais de 2 h sem sucesso. Contado do último sucesso ou, se nunca houve,
 * do cadastro; e só depois da primeira tentativa.
 */
export function isStale(
  feed: { createdAt: Date; lastSyncAt: Date | null; lastSuccessAt: Date | null },
  now: Date,
): boolean {
  if (!feed.lastSyncAt) return false;
  const since = feed.lastSuccessAt ?? feed.createdAt;
  return now.getTime() - since.getTime() > STALE_AFTER_MS;
}

async function findRoom(tx: TenantTx, tenantId: string, roomId: string) {
  const room = await tx.room.findFirst({
    where: { tenantId, id: roomId },
    select: { id: true, name: true },
  });
  if (!room) throw new NotFoundError();
  return room;
}

const roomIdInput = z.uuid();

export async function getRoomCalendars(
  headers: Headers,
  slug: string,
  roomId: string,
  deps: { now?: () => Date } = {},
): Promise<RoomCalendars> {
  // Leitura: o painel suspenso fica só para consulta (D4).
  const { tenantId, role } = await requireMembership(headers, slug, 'reservations.write', {
    allowWhenSuspended: true,
  });
  if (!roomIdInput.safeParse(roomId).success) throw new NotFoundError();
  const now = (deps.now ?? (() => new Date()))();
  const canManage = can(role, 'settings.manage');
  const ready = encryptionReady();

  return withTenant(tenantId, async (tx) => {
    const room = await findRoom(tx, tenantId, roomId);
    const tenant = await tx.tenant.findUniqueOrThrow({
      where: { id: tenantId },
      select: { status: true },
    });
    if (canManage && ready && !isPanelLocked(tenant.status)) {
      // Os links nascem na primeira visita de quem pode gerenciar. Concorrência: o unique
      // (hotel, quarto, canal) deixa só um; o outro pedido é ignorado.
      for (const channel of ICAL_CHANNELS) {
        const token = newToken();
        await tx.icalExportToken.createMany({
          data: [
            {
              tenantId,
              roomId,
              channel,
              tokenEnc: sealSecret(token),
              tokenHash: exportTokenHash(token),
            },
          ],
          skipDuplicates: true,
        });
      }
    }
    const [feeds, tokens] = await Promise.all([
      tx.icalFeed.findMany({
        where: { tenantId, roomId },
        orderBy: [{ createdAt: 'asc' }, { id: 'asc' }],
        select: {
          id: true,
          channel: true,
          urlHost: true,
          lastSyncAt: true,
          lastSuccessAt: true,
          lastError: true,
          createdAt: true,
        },
      }),
      ready
        ? tx.icalExportToken.findMany({
            where: { tenantId, roomId },
            select: { channel: true, tokenEnc: true },
          })
        : Promise.resolve([]),
    ]);
    const exports = ICAL_CHANNELS.flatMap((channel) => {
      const row = tokens.find((t) => t.channel === channel);
      return row ? [{ channel, url: exportUrl(openSecret(row.tokenEnc)) }] : [];
    });
    return {
      room,
      feeds: feeds.map((f) => ({
        id: f.id,
        channel: f.channel,
        host: f.urlHost,
        lastSyncAt: f.lastSyncAt,
        lastSuccessAt: f.lastSuccessAt,
        lastError: f.lastError,
        stale: isStale(f, now),
      })),
      exports,
      canManage,
      encryptionReady: ready,
    };
  });
}

const addInput = z.object({
  roomId: z.uuid(),
  channel: z.enum(ICAL_CHANNELS),
  url: z.string(),
});

export type AddIcalFeedInput = z.input<typeof addInput>;

function isUniqueViolation(error: unknown): boolean {
  return typeof error === 'object' && error !== null && 'code' in error && error.code === 'P2002';
}

export async function addIcalFeed(
  headers: Headers,
  slug: string,
  rawInput: AddIcalFeedInput,
): Promise<{ feedId: string }> {
  const { tenantId, userId } = await requireMembership(headers, slug, 'settings.manage');
  const input = addInput.parse(rawInput);
  const { url, host, hash } = normalizeIcalUrl(input.url);
  if (!encryptionReady()) throw new EncryptionNotConfiguredError();
  try {
    return await withTenant(tenantId, async (tx) => {
      await findRoom(tx, tenantId, input.roomId);
      const feed = await tx.icalFeed.create({
        data: {
          tenantId,
          roomId: input.roomId,
          channel: input.channel,
          urlEnc: sealSecret(url),
          urlHost: host,
          urlHash: hash,
          createdByUserId: userId,
        },
        select: { id: true },
      });
      await recordAudit(tx, {
        actorUserId: userId,
        action: 'ical.feed_added',
        entity: 'ical_feed',
        entityId: feed.id,
        metadata: { roomId: input.roomId, channel: input.channel, host },
      });
      return { feedId: feed.id };
    });
  } catch (error) {
    if (isUniqueViolation(error)) throw new IcalFeedExistsError();
    throw error;
  }
}

const feedInput = z.object({ feedId: z.uuid() });

/**
 * Remove o calendário: libera as noites dos bloqueios dele, apaga os bloqueios, os
 * conflitos (a FK não deixa mantê-los sem o calendário; o histórico fica na auditoria) e o
 * calendário, numa transação.
 */
export async function removeIcalFeed(
  headers: Headers,
  slug: string,
  rawInput: z.input<typeof feedInput>,
): Promise<void> {
  const { tenantId, userId } = await requireMembership(headers, slug, 'settings.manage');
  const parsed = feedInput.safeParse(rawInput);
  if (!parsed.success) throw new NotFoundError();
  const { feedId } = parsed.data;
  await withTenant(tenantId, async (tx) => {
    const feed = await tx.icalFeed.findFirst({
      where: { tenantId, id: feedId },
      select: { roomId: true, channel: true, urlHost: true },
    });
    if (!feed) throw new NotFoundError();
    const blocks = await tx.block.findMany({
      where: { tenantId, icalFeedId: feedId },
      select: { id: true, occupancies: { where: { active: true }, select: { id: true } } },
    });
    for (const block of blocks) {
      if (block.occupancies.length > 0) await release(tx, { tenantId, blockId: block.id });
    }
    const blockIds = blocks.map((b) => b.id);
    await tx.roomOccupancy.deleteMany({ where: { tenantId, blockId: { in: blockIds } } });
    await tx.block.deleteMany({ where: { tenantId, id: { in: blockIds } } });
    const { count: conflicts } = await tx.syncConflict.deleteMany({
      where: { tenantId, icalFeedId: feedId },
    });
    await tx.icalFeed.deleteMany({ where: { tenantId, id: feedId } });
    await recordAudit(tx, {
      actorUserId: userId,
      action: 'ical.feed_removed',
      entity: 'ical_feed',
      entityId: feedId,
      metadata: {
        roomId: feed.roomId,
        channel: feed.channel,
        host: feed.urlHost,
        blocks: blockIds.length,
        conflicts,
      },
    });
  });
}

const rotateInput = z.object({ roomId: z.uuid(), channel: z.enum(ICAL_CHANNELS) });

/** Gera um link novo; o antigo para de funcionar na hora. */
export async function rotateExportToken(
  headers: Headers,
  slug: string,
  rawInput: z.input<typeof rotateInput>,
): Promise<{ url: string }> {
  const { tenantId, userId } = await requireMembership(headers, slug, 'settings.manage');
  const input = rotateInput.parse(rawInput);
  if (!encryptionReady()) throw new EncryptionNotConfiguredError();
  const token = newToken();
  await withTenant(tenantId, async (tx) => {
    await findRoom(tx, tenantId, input.roomId);
    const data = { tokenEnc: sealSecret(token), tokenHash: exportTokenHash(token) };
    await tx.icalExportToken.upsert({
      where: {
        tenantId_roomId_channel: { tenantId, roomId: input.roomId, channel: input.channel },
      },
      create: { tenantId, roomId: input.roomId, channel: input.channel, ...data },
      update: data,
    });
    await recordAudit(tx, {
      actorUserId: userId,
      action: 'ical.export_rotated',
      entity: 'room',
      entityId: input.roomId,
      metadata: { channel: input.channel },
    });
  });
  return { url: exportUrl(token) };
}
