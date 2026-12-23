/**
 * Pré-check-in por link (spec Fase 5A §5.5). A recepção (`frontdesk.operate`) emite um link
 * `/pre-checkin/<token>` e manda ao hóspede; o hóspede preenche a ficha completa, sem conta.
 *
 * - O token (32 bytes aleatórios, base64url) só existe no link: o banco guarda o SHA-256 (hex),
 *   como o link de exportação do iCal. Emitir de novo troca o hash: o link antigo para de valer.
 * - O link não tem o slug do hotel: `precheckin_lookup` (SECURITY DEFINER) troca o hash por
 *   hotel e reserva; daí em diante tudo roda em `withTenant`.
 * - Vale até o fim do dia seguinte à última saída, no fuso do hotel. Desconhecido e vencido
 *   dão a mesma resposta (`null` / `NotFoundError`): o link não revela se existiu.
 * - Enviado uma vez, fecha (`PrecheckinClosedError`): correções são no balcão.
 * - Limite por IP (10 em 10 min) e por token (5 em 10 min). Audit sem dados pessoais.
 */
import { createHash, randomBytes, randomUUID } from 'node:crypto';

import { ZodError, z } from 'zod';

import { getBrand } from '@/brands/registry';
import type { HotelBrand } from '@/brands/types';
import { publicUrl } from '@/config/public-url';
import { addDays, fromDbDate, startOfDayIn, type LocalDate } from '@/lib/dates';
import { normalizeBrPhone } from '@/lib/phone';
import type { GuestDocumentKind } from '@/generated/prisma/enums';
import { recordAudit } from '@/modules/audit/audit';
import {
  DOCUMENTS_CONSENT_VERSION,
  DocumentError,
  MAX_ACTIVE_PER_SLOT,
  MAX_PRECHECKIN_BYTES,
  checkFile,
  storageOf,
  type DocumentDeps,
} from '@/modules/documents/documents';
import { InvalidTransitionError, lockReservation, mapped } from '@/modules/reservations/shared';
import { NotFoundError } from '@/server/auth/errors';
import { requireMembership } from '@/server/auth/session';
import { db } from '@/server/db/client';
import { withTenant, type TenantTx } from '@/server/db/tenant';
import { RateLimitedError, consumeRateLimit } from '@/server/security/rate-limit';
import { sealBytes } from '@/server/security/secrets';
import { getStorage } from '@/server/storage/get-storage';
import { objectKey } from '@/server/storage/object-key';

import { GuestAnonymizedError, writeFicha } from './ficha';
import { completeFichaSchemaFor } from './ficha-rules';
import { loadFnrhDomains, type FnrhDomains } from './fnrh-domains';
import { guestCapacity, reservationGuests } from './reservation-guests';

/** Versão do texto de consentimento mostrado na página pública (muda quando o texto muda). */
export const PRECHECKIN_CONSENT_VERSION = '2026-12-16';

export const PRECHECKIN_ALREADY_SUBMITTED =
  'O hóspede já enviou a ficha pelo link. Para corrigir algum dado, edite a ficha aqui.';

const WINDOW_SECONDS = 10 * 60;
const LIMIT_PER_IP = 10;
const LIMIT_PER_TOKEN = 5;
const TOKEN = /^[A-Za-z0-9_-]{43}$/;

/** Reserva que já acabou ou não vai acontecer: não faz sentido pedir a ficha. */
const CLOSED_STATUSES = new Set(['CHECKED_OUT', 'CANCELLED', 'NO_SHOW', 'EXPIRED']);

/**
 * O hóspede já enviou a ficha: não dá para enviar de novo nem gerar link novo. A mensagem
 * padrão é para o hóspede; a recepção recebe a sua (`PRECHECKIN_ALREADY_SUBMITTED`).
 */
export class PrecheckinClosedError extends Error {
  constructor(
    message = 'Recebemos sua ficha. Se precisar corrigir algo, fale com a recepção na chegada.',
  ) {
    super(message);
    this.name = 'PrecheckinClosedError';
  }
}

/** SHA-256 (hex) do token do link: é o que fica no banco e o que a busca procura. */
export function precheckinTokenHash(token: string): string {
  return createHash('sha256').update(token).digest('hex');
}

export interface PrecheckinLink {
  url: string;
  /** `https://wa.me/...` com a mensagem pronta; null quando a reserva não tem telefone. */
  whatsappUrl: string | null;
}

export function buildPrecheckinLink(
  token: string,
  contact: { hotelName: string; code: string; phone: string | null },
): PrecheckinLink {
  const url = publicUrl(`/pre-checkin/${token}`);
  const phone = contact.phone && normalizeBrPhone(contact.phone);
  const message =
    `Olá! Aqui é da recepção de ${contact.hotelName}. Para agilizar sua chegada ` +
    `(reserva ${contact.code}), preencha sua ficha de hóspede por este link: ${url}`;
  return {
    url,
    whatsappUrl: phone
      ? `https://wa.me/${phone.slice(1)}?text=${encodeURIComponent(message)}`
      : null,
  };
}

/** Fim do dia seguinte à última saída, no fuso do hotel (= início do dia depois dele). */
function expiryFor(timezone: string, lastCheckOut: LocalDate): Date {
  return startOfDayIn(timezone, addDays(lastCheckOut, 2));
}

export interface IssuedPrecheckinToken {
  /** O token em claro: só existe no link (o banco guarda o hash). */
  token: string;
  preCheckinId: string;
  expiresAt: Date;
  /** Já havia link: o anterior deixou de valer. */
  rotated: boolean;
}

/**
 * Núcleo sem sessão da emissão do link (a recepção e, na Frente 2, o lembrete automático).
 * Trava a reserva, confere se ainda faz sentido pedir a ficha e troca o hash mantendo o id do
 * `pre_checkin`, com `issued_at = now`. Na mesma transação, os documentos ainda soltos daquele
 * pré-check-in (subidos com o link anterior e não ligados a um hóspede) viram `ORPHAN`: um
 * arquivo subido por um link vazado nunca chega ao hóspede (spec 5B §5.1.2).
 */
export async function issuePrecheckinToken(
  tx: TenantTx,
  tenantId: string,
  reservationId: string,
  now: Date,
  generateToken: () => string = () => randomBytes(32).toString('base64url'),
): Promise<IssuedPrecheckinToken> {
  const { status } = await lockReservation(tx, tenantId, reservationId);
  if (CLOSED_STATUSES.has(status)) {
    throw new InvalidTransitionError(
      status,
      null,
      'O pré-check-in só vale para reservas que ainda vão chegar ou estão hospedadas.',
    );
  }
  const r = await tx.reservation.findUniqueOrThrow({
    where: { tenantId_id: { tenantId, id: reservationId } },
    select: {
      guest: { select: { anonymizedAt: true } },
      tenant: { select: { timezone: true } },
      stays: { orderBy: { checkOut: 'desc' }, take: 1, select: { checkOut: true } },
      preCheckins: { select: { id: true, submittedAt: true } },
    },
  });
  if (r.guest.anonymizedAt) throw new GuestAnonymizedError();
  // Já enviado: link novo não serve para nada (correções são na recepção).
  if (r.preCheckins[0]?.submittedAt) {
    throw new PrecheckinClosedError(PRECHECKIN_ALREADY_SUBMITTED);
  }
  const last = r.stays[0];
  if (!last) throw new NotFoundError();
  const expiresAt = expiryFor(r.tenant.timezone, fromDbDate(last.checkOut));
  if (expiresAt <= now) {
    throw new InvalidTransitionError(status, null, 'A estadia desta reserva já terminou.');
  }

  const token = generateToken();
  const tokenHash = precheckinTokenHash(token);
  const rotated = r.preCheckins.length > 0;
  const { id: preCheckinId } = await tx.preCheckin.upsert({
    where: { reservationId },
    create: { tenantId, reservationId, tokenHash, expiresAt, issuedAt: now },
    update: { tokenHash, expiresAt, issuedAt: now },
    select: { id: true },
  });
  if (rotated) {
    await tx.guestDocument.updateMany({
      where: { tenantId, preCheckinId, guestId: null, deletedAt: null },
      data: { deletedAt: now, deleteReason: 'ORPHAN' },
    });
  }
  return { token, preCheckinId, expiresAt, rotated };
}

/**
 * Emite (ou troca) o link de pré-check-in da reserva. Reemitir troca o token; o envio já
 * recebido continua recebido.
 */
export async function issuePrecheckinLink(
  headers: Headers,
  slug: string,
  { reservationId }: { reservationId: string },
  now: Date = new Date(),
  deps: { generateToken?: () => string } = {},
): Promise<PrecheckinLink> {
  const { tenantId, userId } = await requireMembership(headers, slug, 'frontdesk.operate');
  if (!z.uuid().safeParse(reservationId).success) throw new NotFoundError();

  return mapped(() =>
    withTenant(tenantId, async (tx) => {
      const { token, rotated } = await issuePrecheckinToken(
        tx,
        tenantId,
        reservationId,
        now,
        deps.generateToken,
      );
      const r = await tx.reservation.findUniqueOrThrow({
        where: { tenantId_id: { tenantId, id: reservationId } },
        select: {
          code: true,
          guest: { select: { phone: true } },
          tenant: { select: { name: true, brandKey: true } },
        },
      });
      const brand = r.tenant.brandKey ? getBrand(r.tenant.brandKey) : null;
      const link = buildPrecheckinLink(token, {
        hotelName: brand?.displayName ?? r.tenant.name,
        code: r.code,
        phone: r.guest.phone,
      });
      await recordAudit(tx, {
        actorUserId: userId,
        action: 'guest.precheckin_link_issued',
        entity: 'reservation',
        entityId: reservationId,
        metadata: { reservationId, rotated, hasWhatsapp: link.whatsappUrl !== null },
      });
      return link;
    }),
  );
}

interface Lookup {
  tenant_id: string;
  reservation_id: string;
  expires_at: Date;
  submitted_at: Date | null;
}

/** Hash → hotel e reserva, pela função SECURITY DEFINER. Vencido conta como inexistente. */
async function lookup(tokenHash: string, now: Date): Promise<Lookup | null> {
  const rows = await db.$queryRaw<Lookup[]>`
    select tenant_id, reservation_id, expires_at, submitted_at
      from public.precheckin_lookup(${tokenHash})`;
  const found = rows[0];
  return found && found.expires_at > now ? found : null;
}

/** O que a página pública mostra: hotel, datas e se já foi enviado. Nada de dados pessoais. */
export interface PrecheckinView {
  tenantId: string;
  reservationId: string;
  hotelName: string;
  brand: HotelBrand | null;
  code: string;
  checkIn: LocalDate;
  checkOut: LocalDate;
  submitted: boolean;
  /** Primeiro nome do hóspede, para a saudação (o resto ele mesmo digita). */
  firstName: string;
  /** As opções oficiais da FNRH para os selects do formulário. */
  domains: FnrhDomains;
  /** Quantas pessoas a reserva comporta (`adults + children`, contando o principal). */
  capacity: number;
  /** Quantos hóspedes a recepção já cadastrou (só a contagem: nada dos acompanhantes). */
  registeredCount: number;
  /** Fotos de documento no formulário; `OFF` sempre que o servidor não tem storage. */
  documentsMode: PrecheckinDocumentsMode;
}

export type PrecheckinDocumentsMode = 'OFF' | 'OPTIONAL' | 'REQUIRED';

/** O modo configurado pelo hotel, ou `OFF` quando o servidor não tem storage (§5.1.7). */
async function documentsModeOf(tx: TenantTx, tenantId: string): Promise<PrecheckinDocumentsMode> {
  if (getStorage() === null) return 'OFF';
  const settings = await tx.tenantSettings.findUnique({
    where: { tenantId },
    select: { precheckinDocuments: true },
  });
  return settings?.precheckinDocuments ?? 'OPTIONAL';
}

/** Link válido → a reserva; desconhecido, vencido ou de hóspede anonimizado → `null`. */
export async function findPrecheckin(
  token: string,
  now: Date = new Date(),
): Promise<PrecheckinView | null> {
  if (!TOKEN.test(token)) return null;
  const found = await lookup(precheckinTokenHash(token), now);
  if (!found) return null;
  const tenantId = found.tenant_id;
  return withTenant(tenantId, async (tx) => {
    const r = await tx.reservation.findFirst({
      where: { tenantId, id: found.reservation_id },
      select: {
        code: true,
        status: true,
        guest: { select: { name: true, anonymizedAt: true } },
        tenant: { select: { name: true, brandKey: true } },
        stays: { select: { checkIn: true, checkOut: true } },
      },
    });
    // Reserva que deixou de valer depois do link (cancelada, não compareceu...): 404 igual.
    if (!r || r.guest.anonymizedAt || CLOSED_STATUSES.has(r.status) || r.stays.length === 0) {
      return null;
    }
    const checkIns = r.stays.map((s) => fromDbDate(s.checkIn)).sort();
    const checkOuts = r.stays.map((s) => fromDbDate(s.checkOut)).sort();
    const brand = r.tenant.brandKey ? getBrand(r.tenant.brandKey) : null;
    return {
      tenantId,
      reservationId: found.reservation_id,
      hotelName: brand?.displayName ?? r.tenant.name,
      brand: brand ?? null,
      code: r.code,
      checkIn: checkIns[0]!,
      checkOut: checkOuts.at(-1)!,
      submitted: found.submitted_at !== null,
      firstName: r.guest.name.trim().split(/\s+/)[0] ?? '',
      domains: await loadFnrhDomains(tx),
      capacity: await guestCapacity(tx, tenantId, found.reservation_id),
      registeredCount: (await reservationGuests(tx, tenantId, found.reservation_id)).length,
      documentsMode: await documentsModeOf(tx, tenantId),
    };
  });
}

async function limit(key: string, max: number, now: Date): Promise<void> {
  const { allowed, retryAfterSeconds } = await consumeRateLimit(key, max, WINDOW_SECONDS, now);
  if (!allowed) throw new RateLimitedError(retryAfterSeconds);
}

export const CONSENT_REQUIRED =
  'Para enviar, confirme que concorda com o uso dos seus dados para a sua hospedagem.';

/**
 * O hóspede envia a ficha completa pelo link. Limites primeiro (tentativa recusada também
 * conta), depois consentimento, link e ficha. Grava como a recepção (`writeFicha`), marca
 * recebido e audita `guest.precheckin_submitted` só com os nomes dos campos.
 */
export async function submitPrecheckin(
  token: string,
  data: Record<string, unknown>,
  consent: boolean,
  ip: string,
  now: Date = new Date(),
): Promise<{ fields: string[] }> {
  await limit(`precheckin:ip:${ip}`, LIMIT_PER_IP, now);
  const tokenHash = precheckinTokenHash(token);
  await limit(`precheckin:token:${tokenHash}`, LIMIT_PER_TOKEN, now);
  if (consent !== true) {
    throw new ZodError([
      { code: 'custom', path: ['consent'], message: CONSENT_REQUIRED, input: consent },
    ]);
  }
  if (!TOKEN.test(token)) throw new NotFoundError();
  const found = await lookup(tokenHash, now);
  if (!found) throw new NotFoundError();
  const tenantId = found.tenant_id;
  const reservationId = found.reservation_id;

  return withTenant(tenantId, async (tx) => {
    // Trava a linha: dois envios ao mesmo tempo, só um grava. Token trocado no meio: 404.
    const rows = await tx.$queryRaw<{ token_hash: string; submitted_at: Date | null }[]>`
      select token_hash, submitted_at from pre_checkin
       where tenant_id = ${tenantId}::uuid and reservation_id = ${reservationId}::uuid
       for update`;
    const row = rows[0];
    if (!row || row.token_hash !== tokenHash) throw new NotFoundError();
    if (row.submitted_at) throw new PrecheckinClosedError();
    const reservation = await tx.reservation.findFirst({
      where: { tenantId, id: reservationId },
      select: { status: true, guestId: true },
    });
    if (!reservation || CLOSED_STATUSES.has(reservation.status)) throw new NotFoundError();

    // O formulário de hoje é a ficha do principal (os acompanhantes chegam na Tarefa 9b).
    const { guestId, fields } = await writeFicha(
      tx,
      tenantId,
      reservationId,
      reservation.guestId,
      (checkIn, domains) => completeFichaSchemaFor(domains, checkIn).parse(data),
      // O formulário público começa vazio: contato em branco não apaga o da reserva.
      { keepBlank: ['phone', 'email'] },
    );
    await tx.preCheckin.update({
      where: { reservationId },
      data: { submittedAt: now, consentVersion: PRECHECKIN_CONSENT_VERSION },
    });
    await recordAudit(tx, {
      actorUserId: null,
      action: 'guest.precheckin_submitted',
      entity: 'guest',
      entityId: guestId,
      metadata: { reservationId, fields, consentVersion: PRECHECKIN_CONSENT_VERSION },
    });
    return { fields };
  });
}

const UPLOAD_LIMIT_PER_TOKEN = 20;
const UPLOAD_LIMIT_PER_IP = 30;

export interface UploadPrecheckinDocumentInput {
  token: string;
  /** Índice do hóspede no formulário (0 = principal). */
  slot: number;
  kind: GuestDocumentKind;
  consent: true;
  /** A caixa "Este acompanhante autorizou o envio" do slot (obrigatória do slot 1 em diante). */
  companionAuthorized?: boolean;
  contentType: string;
  bytes: Uint8Array;
  ip: string;
}

interface UploadTarget {
  preCheckinId: string;
  reservationId: string;
  /** O documento do mesmo `(slot, kind)` que o novo substitui (vira `ORPHAN`). */
  replacedIds: string[];
}

/**
 * Checagens do upload do pré-check-in, antes do `put` e de novo sob `lockReservation`: o link
 * ainda é o atual e não foi enviado, a reserva vale, o hotel recebe fotos, o slot cabe na
 * reserva e os tetos (3 ativos por slot, 60 MB somados) comportam o arquivo. O documento do
 * mesmo `(slot, kind)` é substituído, então não conta nos tetos.
 */
async function checkPrecheckinUpload(
  tx: TenantTx,
  found: Lookup,
  tokenHash: string,
  input: { slot: number; kind: GuestDocumentKind; sizeBytes: number },
  lock: boolean,
): Promise<UploadTarget> {
  const tenantId = found.tenant_id;
  const reservationId = found.reservation_id;
  // Ordem das travas: reserva e depois a linha do pré-check-in (a mesma da emissão do link).
  if (lock) await lockReservation(tx, tenantId, reservationId);
  const rows = lock
    ? await tx.$queryRaw<{ id: string; token_hash: string; submitted_at: Date | null }[]>`
        select id, token_hash, submitted_at from pre_checkin
         where tenant_id = ${tenantId}::uuid and reservation_id = ${reservationId}::uuid
           for update`
    : await tx.$queryRaw<{ id: string; token_hash: string; submitted_at: Date | null }[]>`
        select id, token_hash, submitted_at from pre_checkin
         where tenant_id = ${tenantId}::uuid and reservation_id = ${reservationId}::uuid`;
  const row = rows[0];
  // Link trocado ou já enviado: o mesmo 404 do link desconhecido.
  if (!row || row.token_hash !== tokenHash || row.submitted_at) throw new NotFoundError();
  const reservation = await tx.reservation.findFirst({
    where: { tenantId, id: reservationId },
    select: { status: true, guest: { select: { anonymizedAt: true } } },
  });
  if (!reservation || reservation.guest.anonymizedAt || CLOSED_STATUSES.has(reservation.status)) {
    throw new NotFoundError();
  }
  if ((await documentsModeOf(tx, tenantId)) === 'OFF') throw new DocumentError('OFF');
  if (input.slot >= (await guestCapacity(tx, tenantId, reservationId))) {
    throw new DocumentError('SLOT');
  }

  const active = await tx.guestDocument.findMany({
    where: { tenantId, preCheckinId: row.id, guestId: null, deletedAt: null },
    select: { id: true, slot: true, kind: true, sizeBytes: true },
  });
  const replaced = active.filter((d) => d.slot === input.slot && d.kind === input.kind);
  const kept = active.filter((d) => !replaced.includes(d));
  if (kept.filter((d) => d.slot === input.slot).length >= MAX_ACTIVE_PER_SLOT) {
    throw new DocumentError('SLOT_LIMIT');
  }
  const total = kept.reduce((sum, d) => sum + d.sizeBytes, 0);
  if (total + input.sizeBytes > MAX_PRECHECKIN_BYTES) throw new DocumentError('PRECHECKIN_TOTAL');
  return { preCheckinId: row.id, reservationId, replacedIds: replaced.map((d) => d.id) };
}

/**
 * O hóspede anexa a foto de um documento pelo link (spec 5B §5.1.3), antes de enviar a ficha:
 * a linha fica solta (`guestId` null) com `preCheckinId`, `slot` e os 16 primeiros caracteres
 * do hash do token; o envio da ficha liga os do token atual aos hóspedes. Limites primeiro
 * (tentativa recusada também conta); link desconhecido, vencido ou já enviado dão o mesmo 404.
 * Mesma sequência do painel: tipo fora de transação → checagens → cifra e `put` fora de
 * transação → `lockReservation`, checagens de novo e a linha (o anterior do mesmo
 * `(slot, kind)` vira `ORPHAN`). Audit sem ator e só com ids, slot, tipo, mime e tamanho.
 */
export async function uploadPrecheckinDocument(
  input: UploadPrecheckinDocumentInput,
  deps: DocumentDeps = {},
): Promise<{ documentId: string }> {
  const now = (deps.now ?? (() => new Date()))();
  const tokenHash = precheckinTokenHash(input.token);
  const tokenPrefix = tokenHash.slice(0, 16);
  await limit(`precheckin:upload:ip:${input.ip}`, UPLOAD_LIMIT_PER_IP, now);
  await limit(`precheckin:upload:token:${tokenPrefix}`, UPLOAD_LIMIT_PER_TOKEN, now);

  if (!TOKEN.test(input.token)) throw new NotFoundError();
  const found = await lookup(tokenHash, now);
  if (!found) throw new NotFoundError();
  const tenantId = found.tenant_id;

  const storage = storageOf(deps);
  if (input.consent !== true) throw new DocumentError('CONSENT');
  if (!Number.isInteger(input.slot) || input.slot < 0) throw new DocumentError('SLOT');
  if (input.slot >= 1 && input.companionAuthorized !== true) {
    throw new DocumentError('COMPANION_CONSENT');
  }
  const { kind, bytes } = input;

  // 1. Fora de transação: tamanho e tipo pelos primeiros bytes.
  const mime = checkFile(bytes, input.contentType);
  const target = { slot: input.slot, kind, sizeBytes: bytes.byteLength };

  // 2. Transação curta: link atual, reserva válida, slot e tetos.
  await withTenant(tenantId, (tx) => checkPrecheckinUpload(tx, found, tokenHash, target, false));

  // 3. Fora de transação: cifra e guarda. Se falhar, nada é gravado.
  const documentId = randomUUID();
  const key = objectKey(tenantId, documentId);
  try {
    await storage.put(key, sealBytes(bytes, `${tenantId}:${documentId}`));
  } catch (error) {
    throw new DocumentError('STORAGE', { cause: error, tenantId });
  }

  // 4. Com a trava da reserva: repete as checagens, substitui o do mesmo (slot, kind) e grava.
  const sha256 = createHash('sha256').update(bytes).digest('hex');
  try {
    await withTenant(tenantId, async (tx) => {
      const { preCheckinId, reservationId, replacedIds } = await checkPrecheckinUpload(
        tx,
        found,
        tokenHash,
        target,
        true,
      );
      if (replacedIds.length > 0) {
        await tx.guestDocument.updateMany({
          where: { tenantId, id: { in: replacedIds }, deletedAt: null },
          data: { deletedAt: now, deleteReason: 'ORPHAN' },
        });
      }
      await tx.guestDocument.create({
        data: {
          id: documentId,
          tenantId,
          guestId: null,
          reservationId,
          preCheckinId,
          slot: input.slot,
          uploadTokenPrefix: tokenPrefix,
          kind,
          storageKey: key,
          mime,
          sizeBytes: bytes.byteLength,
          sha256,
          consentVersion: DOCUMENTS_CONSENT_VERSION,
          uploadedByUserId: null,
          createdAt: now,
        },
      });
      await recordAudit(tx, {
        actorUserId: null,
        action: 'guest.document_uploaded',
        entity: 'guest_document',
        entityId: documentId,
        metadata: { documentId, slot: input.slot, kind, mime, sizeBytes: bytes.byteLength },
      });
    });
  } catch (error) {
    await storage.delete(key).catch(() => undefined);
    throw error;
  }
  return { documentId };
}
