/**
 * Reaceite dos termos (Fase 6B, spec §5.8): em que pé está o aceite do hotel e o aceite do Dono.
 * O contrato é com o hotel: só o Dono aceita (`terms.accept`), e o último aceite fica em
 * `Subscription.termsVersion`, com o histórico em `terms_acceptance` (só inserção).
 */
import { z } from 'zod';

import { recordAudit } from '@/modules/audit/audit';
import { can, type Role } from '@/server/auth/permissions';
import { requireMembership } from '@/server/auth/session';
import { withTenant } from '@/server/db/tenant';

import {
  currentTermsVersion,
  termsVersionIndex,
  upcomingTermsVersion,
  type TermsVersion,
} from './terms';

export interface TermsStatus {
  /** Último aceite anterior à vigente: o Dono é levado à página de reaceite. */
  pending: boolean;
  /** Hotel sem `Subscription` ou sem `termsVersion`: só a faixa, sem redirecionamento. */
  unaccepted: boolean;
  /** Há versão anunciada e o hotel ainda não a aceitou. */
  upcomingUnaccepted: boolean;
  upcoming: TermsVersion | null;
  current: TermsVersion;
  /** O papel pode aceitar (`terms.accept`, só o Dono). */
  canAccept: boolean;
}

/** Situação dos termos do hotel para o papel dado, na hora `now`. */
export async function termsStatusFor(
  tenantId: string,
  role: Role,
  now: Date,
): Promise<TermsStatus> {
  const subscription = await withTenant(tenantId, (tx) =>
    tx.subscription.findUnique({ where: { tenantId }, select: { termsVersion: true } }),
  );
  const current = currentTermsVersion(now);
  const upcoming = upcomingTermsVersion(now);
  const accepted = subscription?.termsVersion ?? null;
  const acceptedIndex = termsVersionIndex(accepted);
  return {
    pending: accepted !== null && acceptedIndex < termsVersionIndex(current.version),
    unaccepted: accepted === null,
    upcomingUnaccepted: upcoming !== null && acceptedIndex < termsVersionIndex(upcoming.version),
    upcoming,
    current,
    canAccept: can(role, 'terms.accept'),
  };
}

/**
 * A versão que a página de reaceite oferece: a vigente, se o hotel ainda não a aceitou; senão a
 * anunciada, se ainda não a aceitou; senão nenhuma.
 */
export function versionToAccept(status: TermsStatus): TermsVersion | null {
  if (status.pending || status.unaccepted) return status.current;
  if (status.upcomingUnaccepted) return status.upcoming;
  return null;
}

export const TERMS_VERSION_GONE =
  'Essa versão dos termos não está mais valendo. Recarregue a página.';

/** A versão enviada não é a vigente nem a anunciada (a página ficou aberta de um dia para o outro). */
export class TermsVersionNotAcceptableError extends Error {
  constructor() {
    super(TERMS_VERSION_GONE);
    this.name = 'TermsVersionNotAcceptableError';
  }
}

const acceptInput = z.object({ version: z.string().trim().min(1).max(64) });

/**
 * O Dono aceita a versão vigente ou a anunciada. Idempotente: se o hotel já aceitou essa versão
 * (ou uma mais nova), devolve `{ accepted: false }` sem gravar. Senão grava a linha `REACCEPT`, o
 * último aceite em `Subscription` e a auditoria `tenant.terms_accepted`, na mesma transação, com o
 * hotel travado (dois cliques ao mesmo tempo gravam uma linha só).
 */
export async function acceptTerms(
  headers: Headers,
  tenantSlug: string,
  rawInput: unknown,
  deps: { now?: () => Date } = {},
): Promise<{ accepted: boolean }> {
  const { tenantId, userId } = await requireMembership(headers, tenantSlug, 'terms.accept');
  const parsed = acceptInput.safeParse(rawInput);
  if (!parsed.success) throw new TermsVersionNotAcceptableError();
  const { version } = parsed.data;
  const now = (deps.now ?? (() => new Date()))();
  const acceptable = [currentTermsVersion(now).version, upcomingTermsVersion(now)?.version];
  if (!acceptable.includes(version)) throw new TermsVersionNotAcceptableError();

  return withTenant(tenantId, async (tx) => {
    await tx.$queryRaw`select id from tenant where id = ${tenantId}::uuid for update`;
    const subscription = await tx.subscription.findUnique({
      where: { tenantId },
      select: { termsVersion: true },
    });
    if (termsVersionIndex(subscription?.termsVersion ?? null) >= termsVersionIndex(version)) {
      return { accepted: false };
    }
    await tx.termsAcceptance.create({
      data: { tenantId, userId, version, source: 'REACCEPT', acceptedAt: now },
    });
    await tx.subscription.upsert({
      where: { tenantId },
      create: { tenantId, termsVersion: version, termsAcceptedAt: now },
      update: { termsVersion: version, termsAcceptedAt: now },
    });
    await recordAudit(tx, {
      actorUserId: userId,
      action: 'tenant.terms_accepted',
      entity: 'tenant',
      entityId: tenantId,
      metadata: { termsVersion: version, source: 'REACCEPT' },
    });
    return { accepted: true };
  });
}
