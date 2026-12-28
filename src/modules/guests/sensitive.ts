/**
 * Dados sensíveis do hóspede (Fase 5B §5.2.2): raça e deficiência, opcionais, nos códigos da
 * FNRH (`pessoas/racas`, `pessoas/opcao_deficiencia`, `pessoas/tipos_deficiencia`).
 *
 * - Só com consentimento específico (`SENSITIVE_CONSENT_VERSION`), separado do da ficha: do
 *   próprio titular (`SELF`), do responsável pelo menor (`GUARDIAN`) ou, no balcão, com a
 *   recepção marcando que o hóspede pediu (`DESK`).
 * - Cada campo é cifrado com `sealBound(código, 'sensitive', '<tenantId>:<guestId>')`: copiado
 *   para outra linha, não abre (`SecretError`).
 * - Ver (`revealSensitive`) exige `guests.view_documents` e audita `guest.sensitive_viewed` antes
 *   de decifrar. Gravar e remover exigem também `frontdesk.operate`. Os audits levam só o id do
 *   hóspede e os nomes dos campos, nunca os códigos.
 * - A Limpeza nunca chega aqui. Tudo passa com o hotel suspenso, como a ficha.
 * - Salvar e remover pelo balcão recalculam os envios à FNRH (`reconcileFnrh`), como a ficha.
 */
import { z } from 'zod';

import { recordAudit } from '@/modules/audit/audit';
import { reconcileFnrh } from '@/modules/fnrh/enqueue';
import { lockReservation } from '@/modules/reservations/shared';
import { ForbiddenError, NotFoundError } from '@/server/auth/errors';
import { can } from '@/server/auth/permissions';
import { requireMembership } from '@/server/auth/session';
import { withTenant, type TenantTx } from '@/server/db/tenant';
import { openBound, sealBound } from '@/server/security/secrets';

import { GuestAnonymizedError } from './ficha';
import { domainCode } from './ficha-rules';
import { loadFnrhDomains, type FnrhDomains } from './fnrh-domains';
import { reservationGuests } from './reservation-guests';

export const SENSITIVE_CONSENT_VERSION = '2026-12-22';

export const SENSITIVE_CONSENT_TEXT =
  'Quero informar raça e deficiência para a ficha do governo. É opcional. Só a recepção vê, e cada acesso fica registrado.';

export const DISABILITY_TYPE_REQUIRED = 'Escolha o tipo de deficiência.';
export const DISABILITY_TYPE_FORBIDDEN = 'O tipo de deficiência só vale quando a resposta é "Sim".';

export const SENSITIVE_FIELDS = ['race', 'disability', 'disabilityType'] as const;
export type SensitiveField = (typeof SENSITIVE_FIELDS)[number];

export type SensitiveData = Record<SensitiveField, string | null>;

const COLUMN = {
  race: 'raceEnc',
  disability: 'disabilityEnc',
  disabilityType: 'disabilityTypeEnc',
} as const satisfies Record<SensitiveField, string>;

/**
 * Formato dos dados sensíveis com as opções oficiais em vigor. Em branco vira null. O tipo de
 * deficiência é obrigatório quando a resposta é `SIM` e proibido nos outros casos.
 */
export function sensitiveSchemaFor(domains: FnrhDomains) {
  return z
    .object({
      race: domainCode(domains['pessoas/racas']),
      disability: domainCode(domains['pessoas/opcao_deficiencia']),
      disabilityType: domainCode(domains['pessoas/tipos_deficiencia']),
    })
    .superRefine((value, ctx) => {
      if (value.disability === 'SIM' && !value.disabilityType) {
        ctx.addIssue({
          code: 'custom',
          path: ['disabilityType'],
          message: DISABILITY_TYPE_REQUIRED,
        });
      }
      if (value.disability !== 'SIM' && value.disabilityType) {
        ctx.addIssue({
          code: 'custom',
          path: ['disabilityType'],
          message: DISABILITY_TYPE_FORBIDDEN,
        });
      }
    });
}

export type SensitiveSource = 'PRECHECKIN' | 'DESK';
export type SensitiveConsentBy = 'SELF' | 'GUARDIAN' | 'DESK';

export interface WriteSensitiveMeta {
  source: SensitiveSource;
  consentedBy: SensitiveConsentBy;
  /** Obrigatório quando `consentedBy` é `GUARDIAN`: o responsável, hóspede da mesma reserva. */
  guardianGuestId?: string;
  now: Date;
}

function aadOf(tenantId: string, guestId: string): string {
  return `${tenantId}:${guestId}`;
}

function openField(sealed: string | null, aad: string): string | null {
  return sealed ? openBound(sealed, 'sensitive', aad) : null;
}

/**
 * Grava (ou troca) os dados sensíveis de um hóspede, já validados por `sensitiveSchemaFor`, com
 * o consentimento de agora. Devolve os nomes dos campos que mudaram. Quem chama audita.
 */
export async function writeSensitive(
  tx: TenantTx,
  tenantId: string,
  guestId: string,
  data: SensitiveData,
  meta: WriteSensitiveMeta,
): Promise<{ fields: string[] }> {
  if ((meta.consentedBy === 'GUARDIAN') !== Boolean(meta.guardianGuestId)) {
    throw new Error('O responsável só vale (e é obrigatório) no consentimento GUARDIAN.');
  }
  const aad = aadOf(tenantId, guestId);
  const previous = await tx.guestSensitive.findUnique({
    where: { tenantId_guestId: { tenantId, guestId } },
    select: { raceEnc: true, disabilityEnc: true, disabilityTypeEnc: true },
  });
  const fields = SENSITIVE_FIELDS.filter((field) => {
    const before = previous ? openField(previous[COLUMN[field]], aad) : null;
    return before !== data[field];
  });
  const sealed = Object.fromEntries(
    SENSITIVE_FIELDS.map((field) => {
      const value = data[field];
      return [COLUMN[field], value ? sealBound(value, 'sensitive', aad) : null];
    }),
  ) as Record<(typeof COLUMN)[SensitiveField], string | null>;
  const consent = {
    consentVersion: SENSITIVE_CONSENT_VERSION,
    consentAt: meta.now,
    source: meta.source,
    consentedBy: meta.consentedBy,
    guardianGuestId: meta.guardianGuestId ?? null,
  };
  await tx.guestSensitive.upsert({
    where: { tenantId_guestId: { tenantId, guestId } },
    create: { tenantId, guestId, ...sealed, ...consent },
    update: { ...sealed, ...consent },
  });
  return { fields };
}

export interface SensitiveView extends SensitiveData {
  consentVersion: string;
  consentAt: Date;
  consentedBy: SensitiveConsentBy;
}

/** Decifra os dados sensíveis do hóspede (null: nada gravado). Quem chama audita a leitura. */
export async function readSensitive(
  tx: TenantTx,
  tenantId: string,
  guestId: string,
): Promise<SensitiveView | null> {
  const row = await tx.guestSensitive.findUnique({
    where: { tenantId_guestId: { tenantId, guestId } },
    select: {
      raceEnc: true,
      disabilityEnc: true,
      disabilityTypeEnc: true,
      consentVersion: true,
      consentAt: true,
      consentedBy: true,
    },
  });
  if (!row) return null;
  const aad = aadOf(tenantId, guestId);
  return {
    race: openField(row.raceEnc, aad),
    disability: openField(row.disabilityEnc, aad),
    disabilityType: openField(row.disabilityTypeEnc, aad),
    consentVersion: row.consentVersion,
    consentAt: row.consentAt,
    consentedBy: row.consentedBy,
  };
}

const target = z.object({ reservationId: z.uuid(), guestId: z.uuid() });

export interface SensitiveTarget {
  reservationId: string;
  guestId: string;
}

function parseTarget(raw: SensitiveTarget): SensitiveTarget {
  const parsed = target.safeParse({ reservationId: raw.reservationId, guestId: raw.guestId });
  if (!parsed.success) throw new NotFoundError();
  return parsed.data;
}

/** O hóspede precisa ser da reserva (principal ou acompanhante); senão, 404. */
async function requireGuestOf(
  tx: TenantTx,
  tenantId: string,
  { reservationId, guestId }: SensitiveTarget,
): Promise<void> {
  const rows = await reservationGuests(tx, tenantId, reservationId);
  if (!rows.some((row) => row.guestId === guestId)) throw new NotFoundError();
}

/** Ver e editar dados sensíveis: `guests.view_documents`; editar também `frontdesk.operate`. */
async function authorize(headers: Headers, tenantSlug: string, write: boolean) {
  const membership = await requireMembership(headers, tenantSlug, 'guests.view_documents', {
    allowWhenSuspended: true,
  });
  if (write && !can(membership.role, 'frontdesk.operate')) throw new ForbiddenError();
  return membership;
}

/** Mostra os códigos gravados. Audita `guest.sensitive_viewed` antes de decifrar. */
export async function revealSensitive(
  headers: Headers,
  tenantSlug: string,
  rawInput: SensitiveTarget,
): Promise<SensitiveView | null> {
  const { userId, tenantId } = await authorize(headers, tenantSlug, false);
  const input = parseTarget(rawInput);
  return withTenant(tenantId, async (tx) => {
    await requireGuestOf(tx, tenantId, input);
    await recordAudit(tx, {
      actorUserId: userId,
      action: 'guest.sensitive_viewed',
      entity: 'guest',
      entityId: input.guestId,
      metadata: { guestId: input.guestId },
    });
    return readSensitive(tx, tenantId, input.guestId);
  });
}

const saveInput = z.object({
  /** A recepção marca que o próprio hóspede pediu para informar (o consentimento do balcão). */
  guestAsked: z.literal(true),
  data: z.record(z.string(), z.unknown()),
});

export interface SaveSensitiveInput extends SensitiveTarget {
  data: Record<string, unknown>;
  guestAsked: true;
}

/**
 * A recepção grava raça e deficiência a pedido do hóspede (`DESK`). Erros de formato saem como
 * `ZodError` no caminho `['guestAsked']` ou `['data', campo]`.
 */
export async function saveSensitive(
  headers: Headers,
  tenantSlug: string,
  rawInput: SaveSensitiveInput,
  now: Date = new Date(),
): Promise<{ fields: string[] }> {
  const { userId, tenantId } = await authorize(headers, tenantSlug, true);
  const input = parseTarget(rawInput);
  const { data } = saveInput.parse({ guestAsked: rawInput.guestAsked, data: rawInput.data });
  return withTenant(tenantId, async (tx) => {
    // A mesma trava da ficha e da remoção do acompanhante.
    await lockReservation(tx, tenantId, input.reservationId);
    await requireGuestOf(tx, tenantId, input);
    const guest = await tx.guest.findFirst({
      where: { tenantId, id: input.guestId },
      select: { anonymizedAt: true },
    });
    if (!guest) throw new NotFoundError();
    if (guest.anonymizedAt) throw new GuestAnonymizedError();
    const parsed = z
      .object({ data: sensitiveSchemaFor(await loadFnrhDomains(tx)) })
      .parse({ data }).data;
    const { fields } = await writeSensitive(tx, tenantId, input.guestId, parsed, {
      source: 'DESK',
      consentedBy: 'DESK',
      now,
    });
    await recordAudit(tx, {
      actorUserId: userId,
      action: 'guest.sensitive_updated',
      entity: 'guest',
      entityId: input.guestId,
      metadata: { guestId: input.guestId, fields },
    });
    await reconcileFnrh(tx, tenantId, input.reservationId, { now });
    return { fields };
  });
}

/** Apaga a linha dos dados sensíveis do hóspede. Nada gravado: nada a auditar. */
export async function deleteSensitive(
  headers: Headers,
  tenantSlug: string,
  rawInput: SensitiveTarget,
  now: Date = new Date(),
): Promise<{ deleted: boolean }> {
  const { userId, tenantId } = await authorize(headers, tenantSlug, true);
  const input = parseTarget(rawInput);
  return withTenant(tenantId, async (tx) => {
    await lockReservation(tx, tenantId, input.reservationId);
    await requireGuestOf(tx, tenantId, input);
    const { count } = await tx.guestSensitive.deleteMany({
      where: { tenantId, guestId: input.guestId },
    });
    if (count === 0) return { deleted: false };
    await recordAudit(tx, {
      actorUserId: userId,
      action: 'guest.sensitive_deleted',
      entity: 'guest',
      entityId: input.guestId,
      metadata: { guestId: input.guestId },
    });
    await reconcileFnrh(tx, tenantId, input.reservationId, { now });
    return { deleted: true };
  });
}
