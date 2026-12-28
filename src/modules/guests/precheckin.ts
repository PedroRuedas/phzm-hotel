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
 * - Fase 5B: o envio traz os acompanhantes (slots), liga as fotos do link atual a cada hóspede e
 *   grava raça e deficiência só com o consentimento de quem pode dá-lo (`submitPrecheckin`).
 * - Limite por IP (10 em 10 min) e por token (5 em 10 min). Audit sem dados pessoais.
 */
import { createHash, randomBytes, randomUUID } from 'node:crypto';

import { ZodError, z } from 'zod';

import { getBrand } from '@/brands/registry';
import type { HotelBrand } from '@/brands/types';
import { publicUrl } from '@/config/public-url';
import { addDays, fromDbDate, startOfDayIn, type LocalDate } from '@/lib/dates';
import { normalizeBrPhone } from '@/lib/phone';
import type { GuestDocumentKind, MessageChannel } from '@/generated/prisma/enums';
import { recordAudit } from '@/modules/audit/audit';
import { reconcileFnrh } from '@/modules/fnrh/enqueue';
import {
  DOCUMENTS_CONSENT_VERSION,
  DocumentError,
  MAX_ACTIVE_PER_SLOT,
  MAX_PRECHECKIN_BYTES,
  checkFile,
  storageOf,
  type DocumentDeps,
} from '@/modules/documents/documents';
import { recordWhatsappOptIn } from '@/modules/messages/consent';
import { brDate, firstNameOf } from '@/modules/messages/enqueue';
import { enqueueManualMessage } from '@/modules/messages/manual';
import { BUTTON_PARAM } from '@/modules/messages/templates';
import { InvalidTransitionError, lockReservation, mapped } from '@/modules/reservations/shared';
import { NotFoundError } from '@/server/auth/errors';
import { requireMembership } from '@/server/auth/session';
import { db } from '@/server/db/client';
import { withTenant, type TenantTx } from '@/server/db/tenant';
import { RateLimitedError, consumeRateLimit } from '@/server/security/rate-limit';
import { lookupHash, sealBytes } from '@/server/security/secrets';
import { getStorage } from '@/server/storage/get-storage';
import { objectKey } from '@/server/storage/object-key';

import {
  GuestAnonymizedError,
  passportLookupValue,
  primaryOf,
  writeFicha,
  type WriteFichaOptions,
} from './ficha';
import { completeFichaSchemaFor, isMinorOn, type FichaData } from './ficha-rules';
import { loadFnrhDomains, type FnrhDomains } from './fnrh-domains';
import { guestCapacity, reservationGuests } from './reservation-guests';
import {
  SENSITIVE_CONSENT_VERSION,
  SENSITIVE_FIELDS,
  sensitiveSchemaFor,
  writeSensitive,
  type SensitiveData,
  type SensitiveField,
} from './sensitive';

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

/** O link emitido e, com `send`, os canais que entraram na fila agora. */
export interface IssuedPrecheckinLink extends PrecheckinLink {
  queued: MessageChannel[];
}

/**
 * Até quando o aviso `pre_checkin` ainda faz sentido (§5.5.5): o início do dia da entrada, no
 * fuso do hotel. Mandado no dia da entrada ou com o hóspede já hospedado, vale o prazo do link
 * (senão o job o cancelaria como velho logo em seguida).
 */
function precheckinStaleAt(timezone: string, checkIn: LocalDate, expiresAt: Date, now: Date) {
  const arrival = startOfDayIn(timezone, checkIn);
  return arrival > now ? arrival : expiresAt;
}

/**
 * Emite (ou troca) o link de pré-check-in da reserva. Reemitir troca o token; o envio já
 * recebido continua recebido. Com `send` (spec 5B §5.5.5, "Enviar ao hóspede"), enfileira o
 * `pre_checkin` para o principal na mesma transação, pelos canais elegíveis; sem nenhum, recusa
 * (`MessageNotSentError`) e o link anterior continua valendo. Recusado com o hotel suspenso.
 */
export async function issuePrecheckinLink(
  headers: Headers,
  slug: string,
  { reservationId, send = false }: { reservationId: string; send?: boolean },
  now: Date = new Date(),
  deps: { generateToken?: () => string } = {},
): Promise<IssuedPrecheckinLink> {
  const { tenantId, userId } = await requireMembership(headers, slug, 'frontdesk.operate');
  if (!z.uuid().safeParse(reservationId).success) throw new NotFoundError();

  return mapped(() =>
    withTenant(tenantId, async (tx) => {
      const { token, preCheckinId, expiresAt, rotated } = await issuePrecheckinToken(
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
          guestId: true,
          guest: { select: { name: true, phone: true } },
          tenant: { select: { name: true, brandKey: true, timezone: true } },
          stays: { orderBy: { checkIn: 'asc' }, take: 1, select: { checkIn: true } },
        },
      });
      const brand = r.tenant.brandKey ? getBrand(r.tenant.brandKey) : null;
      const hotelName = brand?.displayName ?? r.tenant.name;
      const link = buildPrecheckinLink(token, {
        hotelName,
        code: r.code,
        phone: r.guest.phone,
      });
      await recordAudit(tx, {
        actorUserId: userId,
        action: 'guest.precheckin_link_issued',
        entity: 'reservation',
        entityId: reservationId,
        metadata: { reservationId, rotated, hasWhatsapp: link.whatsappUrl !== null, send },
      });
      let queued: MessageChannel[] = [];
      if (send) {
        const checkIn = fromDbDate(r.stays[0]!.checkIn);
        queued = await enqueueManualMessage(tx, tenantId, userId, {
          template: 'pre_checkin',
          reservationId,
          guestId: r.guestId,
          params: {
            nome: firstNameOf(r.guest.name),
            hotel: hotelName,
            entrada: brDate(checkIn),
            [BUTTON_PARAM]: token,
          },
          // Sem o token em claro: o prefixo do hash identifica este link.
          idempotencyBase: `pre_checkin:${preCheckinId}:${precheckinTokenHash(token).slice(0, 16)}`,
          staleAt: precheckinStaleAt(r.tenant.timezone, checkIn, expiresAt, now),
          now,
        });
      }
      return { ...link, queued };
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

export const COMPANION_LIMIT_MESSAGE =
  'A reserva já tem todos os hóspedes cadastrados. Fale com a recepção.';
export const SENSITIVE_ADULT_COMPANION =
  'Raça e deficiência de acompanhante adulto só podem ser informadas na recepção, pelo próprio hóspede.';
export const SENSITIVE_GUARDIAN_REQUIRED =
  'Para informar raça e deficiência de um menor, confirme que você é o responsável legal por ele.';
export const GUARDIAN_SLOT_INVALID = 'Escolha como responsável outro hóspede desta ficha.';

export type PrecheckinSubmitErrorCode =
  'COMPANION_LIMIT' | 'DOCUMENTS_REQUIRED' | 'SENSITIVE_NOT_ALLOWED';

/** Recusa do envio com texto para o hóspede (o código serve aos testes e à tela). */
export class PrecheckinSubmitError extends Error {
  readonly code: PrecheckinSubmitErrorCode;
  /** O slot do hóspede que causou a recusa, quando é de um só. */
  readonly slot: number | null;

  constructor(code: PrecheckinSubmitErrorCode, message: string, slot: number | null = null) {
    super(message);
    this.name = 'PrecheckinSubmitError';
    this.code = code;
    this.slot = slot;
  }
}

/** Raça e deficiência como chegam do formulário (validadas com `sensitiveSchemaFor`). */
export type SensitiveInput = Partial<Record<SensitiveField, string | null>>;

/** Um hóspede do formulário público. O slot 0 é sempre o principal da reserva. */
export interface PrecheckinGuestInput {
  slot: number;
  /** A ficha (`FichaInput`), validada no serviço com as opções oficiais em vigor. */
  data: Record<string, unknown>;
  /** Para menor: o slot do responsável, outro hóspede deste envio. */
  guardianSlot?: number;
  sensitive?: SensitiveInput;
  /** A caixa do consentimento específico de raça e deficiência. Sem ela, são ignorados. */
  sensitiveConsent?: boolean;
  /** "Sou o responsável legal por este menor" (só vale com `guardianSlot: 0`). */
  guardianConfirmed?: boolean;
  /**
   * As fotos que este hóspede subiu pelo link (os ids que o upload devolveu). Só elas são
   * ligadas a ele: as soltas do link atual que nenhum hóspede listou viram `ORPHAN` no envio.
   */
  documentIds?: string[];
}

export interface PrecheckinSubmission {
  /** O consentimento da ficha: precisa ser `true` (senão `CONSENT_REQUIRED`). */
  consent: boolean;
  /** A caixa do consentimento das fotos do documento. */
  documentsConsent?: boolean;
  /** "Quero receber avisos desta reserva pelo WhatsApp." (vale para o principal, slot 0). */
  whatsappOptIn?: boolean;
  guests: PrecheckinGuestInput[];
}

export interface PrecheckinSubmitResult {
  /** Campos do principal que mudaram. */
  fields: string[];
  guests: Array<{ slot: number; guestId: string; created: boolean }>;
}

const MAX_FORM_GUESTS = 40;

const submissionSchema = z
  .object({
    consent: z.boolean(),
    documentsConsent: z.boolean().optional(),
    whatsappOptIn: z.boolean().optional(),
    guests: z
      .array(
        z.object({
          slot: z.number().int().min(0).max(MAX_FORM_GUESTS),
          data: z.record(z.string(), z.unknown()),
          guardianSlot: z.number().int().min(0).max(MAX_FORM_GUESTS).optional(),
          sensitive: z.record(z.string(), z.unknown()).optional(),
          sensitiveConsent: z.boolean().optional(),
          guardianConfirmed: z.boolean().optional(),
          documentIds: z.array(z.uuid()).max(MAX_ACTIVE_PER_SLOT).optional(),
        }),
      )
      .min(1)
      .max(MAX_FORM_GUESTS),
  })
  .superRefine((value, ctx) => {
    const slots = value.guests.map((g) => g.slot);
    if (!slots.includes(0) || new Set(slots).size !== slots.length) {
      ctx.addIssue({ code: 'custom', path: ['guests'], message: 'Slots inválidos.' });
    }
  });

/**
 * Campos da reserva (valem para todos): o acompanhante sempre recebe os do principal, mesmo que
 * mande outro valor. Senão o último acompanhante gravaria por cima da resposta do titular.
 */
const SHARED_FIELDS = ['travelReason', 'transportMode'] as const;

function blank(value: unknown): boolean {
  return value === undefined || value === null || value === '';
}

function hasSensitive(sensitive: SensitiveInput | undefined): boolean {
  return Boolean(sensitive && SENSITIVE_FIELDS.some((f) => !blank(sensitive[f])));
}

/** Os issues de um hóspede no caminho `['guests', slot, campo]` (tira o `data` do serviço). */
function underSlot(slot: number, issues: readonly z.core.$ZodIssue[], extra: PropertyKey[] = []) {
  return issues.map((issue) => {
    const rest = issue.path[0] === 'data' ? issue.path.slice(1) : issue.path;
    return { ...issue, path: ['guests', slot, ...extra, ...rest] };
  });
}

/** Hash de busca do documento do formulário (CPF ou passaporte), para casar com o balcão. */
function lookupsOf(data: FichaData): { cpf: string | null; passport: string | null } {
  return {
    cpf: data.cpf ? lookupHash(data.cpf) : null,
    passport:
      data.documentType === 'PASSAPORTE' && data.documentNumber
        ? lookupHash(passportLookupValue(data.documentNumber))
        : null,
  };
}

interface PlannedGuest {
  input: PrecheckinGuestInput;
  ficha: FichaData;
  sensitive: SensitiveData | null;
  guestId: string | null;
  created: boolean;
  /** Campos da ficha que o envio mudou neste hóspede (só nomes, para o audit). */
  fields: string[];
}

/**
 * O hóspede envia a ficha pelo link (spec 5B §5.2.1, §5.2.2, §5.1.7): o principal no slot 0 e
 * os acompanhantes nos demais, tudo numa transação. Limites primeiro (tentativa recusada também
 * conta), depois formato, consentimento, link e fichas.
 *
 * - Acompanhante que casa por `cpfLookup`/`passportLookup` com um hóspede da reserva (o balcão já
 *   cadastrou) só preenche os campos vazios dele e não conta no limite; os outros viram `Guest`
 *   novo com a linha em `reservation_guest`. Novos além de `guestCapacity`: `COMPANION_LIMIT`.
 * - Raça e deficiência só com `sensitiveConsent` (sem ele, ignorados): do principal (`SELF`) e
 *   de menores com o principal como responsável e `guardianConfirmed` (`GUARDIAN`). Acompanhante
 *   adulto (ou menor sem a confirmação) que manda esses dados: `SENSITIVE_NOT_ALLOWED`.
 * - Modo `REQUIRED`: cada hóspede com 18 anos ou mais na chegada precisa de `PASSPORT` ou de
 *   `FRONT` + `BACK` entre as fotos do link atual (ou já ligadas a ele nesta reserva pelo
 *   balcão), senão `DOCUMENTS_REQUIRED` com o nome que ele digitou.
 * - Motivo da viagem e meio de transporte são da reserva: valem os do principal para todos.
 * - Fotos do link atual (`uploadTokenPrefix`): cada hóspede recebe só as que listou em
 *   `documentIds` e que são do seu slot. As soltas que ninguém listou (de um acompanhante
 *   removido do formulário, de antes de recarregar a página) viram `ORPHAN` na mesma transação:
 *   o slot pode ter sido de outra pessoa. As de link anterior já são `ORPHAN` e ficam como estão.
 * - `whatsappOptIn`: a autorização de avisos pelo WhatsApp do principal (origem `PRECHECKIN`),
 *   também guardada em `pre_checkin.whatsapp_opt_in` (informativo). Desmarcada não grava saída.
 * - Audits sem ator e só com ids e nomes de campos: `guest.precheckin_submitted` (com os campos
 *   mudados de cada hóspede em `guests[].fields`), `guest.companion_added` (novos),
 *   `guest.sensitive_updated` e `guest.whatsapp_opt_in`.
 */
export async function submitPrecheckin(
  token: string,
  rawInput: PrecheckinSubmission,
  ip: string,
  now: Date = new Date(),
): Promise<PrecheckinSubmitResult> {
  await limit(`precheckin:ip:${ip}`, LIMIT_PER_IP, now);
  const tokenHash = precheckinTokenHash(token);
  await limit(`precheckin:token:${tokenHash}`, LIMIT_PER_TOKEN, now);
  const input = submissionSchema.parse(rawInput) as PrecheckinSubmission;
  if (input.consent !== true) {
    throw new ZodError([
      { code: 'custom', path: ['consent'], message: CONSENT_REQUIRED, input: input.consent },
    ]);
  }
  if (!TOKEN.test(token)) throw new NotFoundError();
  const found = await lookup(tokenHash, now);
  if (!found) throw new NotFoundError();
  const tenantId = found.tenant_id;
  const reservationId = found.reservation_id;
  const tokenPrefix = tokenHash.slice(0, 16);

  return withTenant(tenantId, async (tx) => {
    // Mesma ordem de travas do upload e da emissão: reserva, depois a linha do pré-check-in.
    // Dois envios ao mesmo tempo: só um grava. Token trocado no meio: 404.
    const { status } = await lockReservation(tx, tenantId, reservationId);
    const rows = await tx.$queryRaw<
      { id: string; token_hash: string; submitted_at: Date | null }[]
    >`
      select id, token_hash, submitted_at from pre_checkin
       where tenant_id = ${tenantId}::uuid and reservation_id = ${reservationId}::uuid
       for update`;
    const row = rows[0];
    if (!row || row.token_hash !== tokenHash) throw new NotFoundError();
    if (row.submitted_at) throw new PrecheckinClosedError();
    if (CLOSED_STATUSES.has(status)) throw new NotFoundError();
    const preCheckinId = row.id;

    const reservation = await tx.reservation.findFirst({
      where: { tenantId, id: reservationId },
      select: { stays: { orderBy: { checkIn: 'asc' }, take: 1, select: { checkIn: true } } },
    });
    const firstStay = reservation?.stays[0];
    if (!firstStay) throw new NotFoundError();
    const checkIn = fromDbDate(firstStay.checkIn);
    const domains = await loadFnrhDomains(tx);

    // 1. Formato e completude de todos, de uma vez (o hóspede vê todos os erros juntos).
    const ordered = [...input.guests].sort((a, b) => a.slot - b.slot);
    const slots = new Set(ordered.map((g) => g.slot));
    const primaryData = ordered[0]!.data;
    const issues: z.core.$ZodIssue[] = [];
    const planned: PlannedGuest[] = [];
    for (const guest of ordered) {
      const data = { ...guest.data };
      if (guest.slot > 0) {
        for (const field of SHARED_FIELDS) data[field] = primaryData[field];
      }
      const guardianSlot = guest.slot > 0 ? guest.guardianSlot : undefined;
      if (guardianSlot !== undefined && (guardianSlot === guest.slot || !slots.has(guardianSlot))) {
        issues.push({
          code: 'custom',
          path: ['guests', guest.slot, 'guardianSlot'],
          message: GUARDIAN_SLOT_INVALID,
          input: guardianSlot,
        } as z.core.$ZodIssue);
      }
      const ficha = completeFichaSchemaFor(domains, checkIn, {
        guardianGuest: guardianSlot !== undefined,
      }).safeParse(data);
      if (!ficha.success) issues.push(...underSlot(guest.slot, ficha.error.issues));
      let sensitive: SensitiveData | null = null;
      if (guest.sensitiveConsent === true && hasSensitive(guest.sensitive)) {
        const parsed = sensitiveSchemaFor(domains).safeParse(guest.sensitive);
        if (parsed.success) sensitive = parsed.data;
        else issues.push(...underSlot(guest.slot, parsed.error.issues, ['sensitive']));
      }
      if (ficha.success) {
        planned.push({
          input: guest,
          ficha: ficha.data,
          sensitive,
          guestId: null,
          created: false,
          fields: [],
        });
      }
    }
    if (issues.length > 0) throw new ZodError(issues);

    // Raça e deficiência: só o principal e menores com o principal como responsável confirmado.
    for (const p of planned) {
      if (p.input.slot === 0 || !hasSensitive(p.input.sensitive)) continue;
      const minor = Boolean(p.ficha.birthDate && isMinorOn(p.ficha.birthDate, checkIn));
      if (!minor) {
        throw new PrecheckinSubmitError(
          'SENSITIVE_NOT_ALLOWED',
          SENSITIVE_ADULT_COMPANION,
          p.input.slot,
        );
      }
      if (p.input.guardianSlot !== 0 || p.input.guardianConfirmed !== true) {
        if (p.input.sensitiveConsent === true) {
          throw new PrecheckinSubmitError(
            'SENSITIVE_NOT_ALLOWED',
            SENSITIVE_GUARDIAN_REQUIRED,
            p.input.slot,
          );
        }
      }
    }

    // 2. Quem é quem: principal no slot 0; acompanhantes casam pelo hash do documento.
    const current = await reservationGuests(tx, tenantId, reservationId);
    const primaryId = primaryOf(current)!;
    const companionIds = current.filter((r) => !r.isPrimary).map((r) => r.guestId);
    const candidates = await tx.guest.findMany({
      where: { tenantId, id: { in: companionIds }, anonymizedAt: null },
      select: { id: true, cpfLookup: true, passportLookup: true },
    });
    const claimed = new Set<string>();
    let newCount = 0;
    const capacity = await guestCapacity(tx, tenantId, reservationId);
    for (const p of planned) {
      if (p.input.slot === 0) {
        p.guestId = primaryId;
        continue;
      }
      if (p.input.slot >= capacity) {
        throw new PrecheckinSubmitError('COMPANION_LIMIT', COMPANION_LIMIT_MESSAGE, p.input.slot);
      }
      const { cpf, passport } = lookupsOf(p.ficha);
      const match = candidates.find(
        (c) =>
          !claimed.has(c.id) &&
          ((cpf !== null && c.cpfLookup === cpf) ||
            (passport !== null && c.passportLookup === passport)),
      );
      if (match) {
        claimed.add(match.id);
        p.guestId = match.id;
      } else {
        newCount += 1;
      }
    }
    if (current.length + newCount > capacity) {
      throw new PrecheckinSubmitError('COMPANION_LIMIT', COMPANION_LIMIT_MESSAGE);
    }

    // 3. Novos acompanhantes: o `Guest` e a linha em `reservation_guest`.
    let position = Math.max(0, ...current.map((r) => r.position));
    for (const p of planned) {
      if (p.guestId) continue;
      const guest = await tx.guest.create({
        data: { tenantId, name: p.ficha.name },
        select: { id: true },
      });
      position += 1;
      await tx.reservationGuest.create({
        data: { tenantId, reservationId, guestId: guest.id, isPrimary: false, position },
      });
      p.guestId = guest.id;
      p.created = true;
    }

    // 4. As fichas: o principal mantém o contato da reserva em branco; quem o balcão já
    // cadastrou só ganha o que está vazio; o novo grava tudo.
    let primaryFields: string[] = [];
    const guestIdOfSlot = new Map(planned.map((p) => [p.input.slot, p.guestId!]));
    for (const p of planned) {
      const opts: WriteFichaOptions =
        p.input.slot === 0
          ? { keepBlank: ['phone', 'email'], now }
          : p.created
            ? { keepBlank: SHARED_FIELDS, now }
            : { onlyEmpty: true, now };
      try {
        ({ fields: p.fields } = await writeFicha(
          tx,
          tenantId,
          reservationId,
          p.guestId!,
          () => p.ficha,
          opts,
        ));
      } catch (error) {
        if (error instanceof ZodError) throw new ZodError(underSlot(p.input.slot, error.issues));
        throw error;
      }
      if (p.input.slot === 0) primaryFields = p.fields;
    }

    // 5. Responsável do menor: outro hóspede deste envio (o balcão não é sobrescrito).
    const births = new Map(
      (
        await tx.guest.findMany({
          where: { tenantId, id: { in: [...guestIdOfSlot.values()] } },
          select: { id: true, birthDate: true },
        })
      ).map((g) => [g.id, g]),
    );
    const isMinor = (guestId: string) => {
      const birth = births.get(guestId)?.birthDate;
      return Boolean(birth && isMinorOn(fromDbDate(birth), checkIn));
    };
    for (const p of planned) {
      const guardianSlot = p.input.guardianSlot;
      if (p.input.slot === 0 || guardianSlot === undefined || !isMinor(p.guestId!)) continue;
      await tx.reservationGuest.updateMany({
        where: {
          tenantId,
          reservationId,
          guestId: p.guestId!,
          ...(p.created ? {} : { guardianGuestId: null }),
        },
        data: { guardianGuestId: guestIdOfSlot.get(guardianSlot)! },
      });
    }

    // 6. Raça e deficiência, com o consentimento de quem respondeu.
    let sensitiveWritten = false;
    for (const p of planned) {
      if (!p.sensitive) continue;
      const guardian = p.input.slot > 0;
      if (guardian && !isMinor(p.guestId!)) {
        throw new PrecheckinSubmitError(
          'SENSITIVE_NOT_ALLOWED',
          SENSITIVE_ADULT_COMPANION,
          p.input.slot,
        );
      }
      const { fields } = await writeSensitive(tx, tenantId, p.guestId!, p.sensitive, {
        source: 'PRECHECKIN',
        consentedBy: guardian ? 'GUARDIAN' : 'SELF',
        ...(guardian ? { guardianGuestId: primaryId } : {}),
        now,
      });
      sensitiveWritten = true;
      if (fields.length > 0) {
        await recordAudit(tx, {
          actorUserId: null,
          action: 'guest.sensitive_updated',
          entity: 'guest',
          entityId: p.guestId!,
          metadata: { guestId: p.guestId!, fields, source: 'PRECHECKIN' },
        });
      }
    }

    // 7. Fotos do link atual: conferência do modo REQUIRED e ligação ao hóspede que as listou.
    const looseOfToken = await tx.guestDocument.findMany({
      where: {
        tenantId,
        preCheckinId,
        guestId: null,
        deletedAt: null,
        uploadTokenPrefix: tokenPrefix,
      },
      select: { id: true, slot: true, kind: true },
    });
    // Só o que o próprio hóspede listou, no slot dele: o slot sozinho não diz de quem é a foto.
    const listed = new Map(ordered.map((g) => [g.slot, new Set(g.documentIds ?? [])]));
    const loose = looseOfToken.filter((d) => d.slot !== null && listed.get(d.slot)?.has(d.id));
    if ((await documentsModeOf(tx, tenantId)) === 'REQUIRED') {
      const linked = await tx.guestDocument.findMany({
        where: {
          tenantId,
          reservationId,
          guestId: { in: [...guestIdOfSlot.values()] },
          deletedAt: null,
        },
        select: { guestId: true, kind: true },
      });
      for (const p of planned) {
        if (isMinor(p.guestId!)) continue;
        const kinds = new Set([
          ...loose.filter((d) => d.slot === p.input.slot).map((d) => d.kind),
          ...linked.filter((d) => d.guestId === p.guestId).map((d) => d.kind),
        ]);
        if (!kinds.has('PASSPORT') && !(kinds.has('FRONT') && kinds.has('BACK'))) {
          // O nome que o próprio hóspede digitou: o do cadastro da recepção não sai pelo link.
          throw new PrecheckinSubmitError(
            'DOCUMENTS_REQUIRED',
            `Falta a foto do documento de ${p.ficha.name}.`,
            p.input.slot,
          );
        }
      }
    }
    let documentsLinked = 0;
    for (const [slot, guestId] of guestIdOfSlot) {
      const ids = loose.filter((d) => d.slot === slot).map((d) => d.id);
      if (ids.length === 0) continue;
      const { count } = await tx.guestDocument.updateMany({
        where: { tenantId, id: { in: ids }, guestId: null, deletedAt: null },
        data: { guestId },
      });
      documentsLinked += count;
    }
    const unclaimed = looseOfToken.filter((d) => !loose.includes(d)).map((d) => d.id);
    if (unclaimed.length > 0) {
      await tx.guestDocument.updateMany({
        where: { tenantId, id: { in: unclaimed }, guestId: null, deletedAt: null },
        data: { deletedAt: now, deleteReason: 'ORPHAN' },
      });
    }

    // 8. Avisos pelo WhatsApp: a caixa do principal. Desmarcada não tira uma autorização anterior.
    const whatsappOptIn = input.whatsappOptIn === true;
    if (whatsappOptIn) {
      await recordWhatsappOptIn(tx, tenantId, primaryId, 'PRECHECKIN', now);
      await recordAudit(tx, {
        actorUserId: null,
        action: 'guest.whatsapp_opt_in',
        entity: 'guest',
        entityId: primaryId,
        metadata: { source: 'PRECHECKIN' },
      });
    }

    await tx.preCheckin.update({
      where: { reservationId },
      data: {
        submittedAt: now,
        whatsappOptIn,
        consentVersion: PRECHECKIN_CONSENT_VERSION,
        documentsConsentVersion:
          input.documentsConsent === true || documentsLinked > 0 ? DOCUMENTS_CONSENT_VERSION : null,
        sensitiveConsentVersion: sensitiveWritten ? SENSITIVE_CONSENT_VERSION : null,
      },
    });
    for (const p of planned) {
      if (!p.created) continue;
      await recordAudit(tx, {
        actorUserId: null,
        action: 'guest.companion_added',
        entity: 'guest',
        entityId: p.guestId!,
        metadata: { guestId: p.guestId!, source: 'PRECHECKIN' },
      });
    }
    await recordAudit(tx, {
      actorUserId: null,
      action: 'guest.precheckin_submitted',
      entity: 'guest',
      entityId: primaryId,
      metadata: {
        reservationId,
        fields: primaryFields,
        consentVersion: PRECHECKIN_CONSENT_VERSION,
        guests: planned.map((p) => ({
          slot: p.input.slot,
          guestId: p.guestId,
          created: p.created,
          fields: p.fields,
        })),
        documentsLinked,
        hasSensitive: sensitiveWritten,
        whatsappOptIn,
      },
    });
    // Depois do responsável do menor e dos acompanhantes novos: o estado final decide a FNRH.
    await reconcileFnrh(tx, tenantId, reservationId, { now });
    return {
      fields: primaryFields,
      guests: planned.map((p) => ({
        slot: p.input.slot,
        guestId: p.guestId!,
        created: p.created,
      })),
    };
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
