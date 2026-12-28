import { randomUUID } from 'node:crypto';

import { z } from 'zod';

import { recordAudit } from '@/modules/audit/audit';
import { TRIAL_DAYS } from '@/modules/billing/plans';
import { currentTermsVersion, upcomingTermsVersion } from '@/modules/billing/terms';
import { getAuth } from '@/server/auth/auth';
import { db } from '@/server/db/client';
import { withTenant } from '@/server/db/tenant';

import { isReservedSlug, slugify } from './slug';

const DAY_MS = 24 * 60 * 60 * 1000;

export const registerHotelSchema = z.object({
  ownerName: z.string().min(2).max(80),
  email: z.email(),
  password: z.string().min(10).max(128),
  hotelName: z.string().min(2).max(80),
  slug: z
    .string()
    .trim()
    .toLowerCase()
    .max(48)
    .regex(/^[a-z0-9]+(?:-[a-z0-9]+)*$/)
    .optional(),
  acceptTerms: z.literal(true),
  /**
   * Versão anunciada que o formulário mostrou junto da vigente (link e data de vigência). Só é
   * gravada se ainda for a anunciada no momento do cadastro; senão o aceite fica só na vigente.
   */
  acceptedUpcomingTermsVersion: z.string().trim().max(40).optional(),
});

export type RegisterHotelInput = z.infer<typeof registerHotelSchema>;

export class SlugTakenError extends Error {
  constructor(public readonly slug: string) {
    super(`O endereço "${slug}" não está disponível.`);
    this.name = 'SlugTakenError';
  }
}

export class EmailTakenError extends Error {
  constructor() {
    super('Já existe uma conta com este e-mail.');
    this.name = 'EmailTakenError';
  }
}

interface RegisterHotelDeps {
  now?: () => Date;
}

async function isSlugAvailable(slug: string): Promise<boolean> {
  if (isReservedSlug(slug)) return false;
  // tenant tem RLS; a função SECURITY DEFINER enxerga todos os tenants.
  const rows = await db.$queryRaw<
    { id: string | null }[]
  >`select public.tenant_id_by_slug(${slug}) as id`;
  if (rows[0]?.id) return false;
  return (await db.organization.findUnique({ where: { slug }, select: { id: true } })) === null;
}

export async function registerHotel(
  rawInput: RegisterHotelInput,
  deps: RegisterHotelDeps = {},
): Promise<{ userId: string; tenantId: string; slug: string }> {
  const input = registerHotelSchema.parse(rawInput);
  const now = (deps.now ?? (() => new Date()))();
  const email = input.email.toLowerCase();
  const slug = input.slug ?? (slugify(input.hotelName) || `hotel-${randomUUID().slice(0, 8)}`);

  if (!(await isSlugAvailable(slug))) throw new SlugTakenError(slug);
  if ((await db.user.findUnique({ where: { email }, select: { id: true } })) !== null) {
    throw new EmailTakenError();
  }

  const auth = getAuth();
  let userId: string | undefined;
  let orgId: string | undefined;
  try {
    const signUp = await auth.api.signUpEmail({
      body: { name: input.ownerName, email, password: input.password },
    });
    userId = signUp.user.id;

    // Cria a organization e o membro `owner` (creatorRole) para o userId dado.
    const org = await auth.api.createOrganization({
      body: { name: input.hotelName, slug, userId },
    });
    orgId = org.id;

    const trialEndsAt = new Date(now.getTime() + TRIAL_DAYS * DAY_MS);
    // Durante um aviso prévio (há versão próxima), o cadastro aceita as duas, para quem se
    // cadastra no meio do aviso não ser levado ao reaceite logo depois (spec §5.8). Mas só se o
    // formulário mostrou essa próxima: o aceite gravado é só o do texto que a pessoa viu. Se a
    // versão exibida não é mais a anunciada, fica a vigente e o reaceite cuida do resto.
    const current = currentTermsVersion(now);
    const upcoming = upcomingTermsVersion(now);
    const upcomingShown =
      upcoming !== null && input.acceptedUpcomingTermsVersion === upcoming.version;
    const accepted = upcomingShown ? [current, upcoming] : [current];
    const termsVersion = accepted[accepted.length - 1]!.version;
    // A auditoria entra na mesma transação do tenant: ou grava os dois, ou nenhum.
    await withTenant(org.id, async (tx) => {
      await tx.tenant.create({
        data: {
          id: org.id,
          slug,
          name: input.hotelName,
          status: 'TRIAL',
          trialEndsAt,
          timezone: 'America/Sao_Paulo',
          checkInTime: '14:00',
          checkOutTime: '11:00',
        },
      });
      await tx.subscription.create({
        data: {
          tenantId: org.id,
          plan: 'POUSADA',
          billingCycle: 'MONTHLY',
          termsVersion,
          termsAcceptedAt: now,
        },
      });
      await tx.termsAcceptance.createMany({
        data: accepted.map((entry) => ({
          tenantId: org.id,
          userId: signUp.user.id,
          version: entry.version,
          source: 'SIGNUP' as const,
          acceptedAt: now,
        })),
      });
      await recordAudit(tx, {
        actorUserId: signUp.user.id,
        action: 'tenant.created',
        entity: 'tenant',
        entityId: org.id,
        metadata: { slug },
      });
      await recordAudit(tx, {
        actorUserId: signUp.user.id,
        action: 'tenant.terms_accepted',
        entity: 'tenant',
        entityId: org.id,
        metadata: { termsVersion, source: 'SIGNUP' },
      });
    });
    return { userId, tenantId: org.id, slug };
  } catch (error) {
    // Compensação (tudo ou nada). Tabelas do Better Auth não têm RLS.
    if (orgId) {
      await db.member.deleteMany({ where: { organizationId: orgId } }).catch(logCleanupFailure);
      await db.organization.deleteMany({ where: { id: orgId } }).catch(logCleanupFailure);
    }
    if (userId) {
      await db.user.deleteMany({ where: { id: userId } }).catch(logCleanupFailure);
    }
    if (isUniqueViolation(error)) throw new SlugTakenError(slug);
    throw error;
  }
}

function isUniqueViolation(error: unknown): boolean {
  return typeof error === 'object' && error !== null && 'code' in error && error.code === 'P2002';
}

function logCleanupFailure(cause: unknown): void {
  // A compensação não pode mascarar o erro original, mas a falha não some em silêncio.
  console.error('registerHotel: falha ao desfazer o cadastro parcial', cause);
}
