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
import { createHash, randomBytes } from 'node:crypto';

import { ZodError, z } from 'zod';

import { getBrand } from '@/brands/registry';
import type { HotelBrand } from '@/brands/types';
import { publicUrl } from '@/config/public-url';
import { addDays, fromDbDate, startOfDayIn, type LocalDate } from '@/lib/dates';
import { normalizeBrPhone } from '@/lib/phone';
import { recordAudit } from '@/modules/audit/audit';
import { InvalidTransitionError, lockReservation, mapped } from '@/modules/reservations/shared';
import { NotFoundError } from '@/server/auth/errors';
import { requireMembership } from '@/server/auth/session';
import { db } from '@/server/db/client';
import { withTenant } from '@/server/db/tenant';
import { RateLimitedError, consumeRateLimit } from '@/server/security/rate-limit';

import { GuestAnonymizedError, writeFicha } from './ficha';
import { completeFichaSchemaFor } from './ficha-rules';
import { loadFnrhDomains, type FnrhDomains } from './fnrh-domains';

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
      const { status, code } = await lockReservation(tx, tenantId, reservationId);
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
          guest: { select: { phone: true, anonymizedAt: true } },
          tenant: { select: { name: true, timezone: true, brandKey: true } },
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

      const token = (deps.generateToken ?? (() => randomBytes(32).toString('base64url')))();
      const tokenHash = precheckinTokenHash(token);
      const rotated = r.preCheckins.length > 0;
      await tx.preCheckin.upsert({
        where: { reservationId },
        create: { tenantId, reservationId, tokenHash, expiresAt },
        update: { tokenHash, expiresAt },
      });
      const brand = r.tenant.brandKey ? getBrand(r.tenant.brandKey) : null;
      const link = buildPrecheckinLink(token, {
        hotelName: brand?.displayName ?? r.tenant.name,
        code,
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
