import { randomUUID } from 'node:crypto';
import { readdirSync, readFileSync } from 'node:fs';
import path from 'node:path';

import pg from 'pg';
import { afterAll, beforeAll, describe, expect, it, vi } from 'vitest';

let requestHeaders = new Headers();
vi.mock('next/headers', () => ({ headers: async () => requestHeaders }));

import { registerHotel } from '@/modules/tenants/register-hotel';
import { getAuth } from '@/server/auth/auth';
import { UnauthorizedError } from '@/server/auth/errors';
import { can, type Role } from '@/server/auth/permissions';
import { db } from '@/server/db/client';

import { signInHeaders } from '../setup/auth';
import { ownerUrl } from '../setup/db';
import { deleteTenantBySlugAsOwner } from '../setup/factories';

/**
 * Toda Server Action é um endpoint público: cada export dos `actions.ts` do hotel é chamado
 * sem sessão (e por um papel sem a permissão do módulo) e precisa recusar. A lista de
 * actions vem do próprio módulo, e a de módulos vem do disco: um `actions.ts` novo sem
 * entrada aqui faz o teste falhar. Cada módulo diz o formato do resultado (`shape`), e um
 * adaptador por formato sabe o que é "recusa" naquele formato.
 */
const NO_SETTINGS = 'Você não tem permissão para mudar quartos e tarifas.';
const NO_RESERVATIONS = 'Você não tem permissão para mudar reservas.';

/** Formato do resultado da action: o que conta como recusa (e não como sucesso) nele. */
const SHAPES = {
  /** `ActionResult` (Fase 2): sem sessão lança (redirect /entrar); sem papel, `{ok:false}`. */
  result: {
    prev: null as unknown,
    refusedResult: (outcome: unknown, denied: string) =>
      (outcome as { ok?: boolean; error?: string } | null)?.ok === false &&
      (outcome as { error?: string }).error === denied,
    /** Sem sessão, devolver um resultado (em vez de lançar) já é falha. */
    refusedWithoutSession: () => false,
  },
  /** `InviteState` (equipe, Fase 1): recusa = `formError` presente e nada enviado. */
  invite: {
    prev: { fieldErrors: {} } as unknown,
    refusedResult: (outcome: unknown, denied: string) => {
      const o = outcome as { formError?: string; sentAt?: number } | null;
      return o?.formError === denied && o.sentAt === undefined;
    },
    refusedWithoutSession: (outcome: unknown) => {
      const o = outcome as { formError?: string; sentAt?: number } | null;
      return o?.formError !== undefined && o.sentAt === undefined;
    },
  },
} as const;

const MODULES = {
  equipe: {
    load: () => import('@/app/(app)/[tenantSlug]/equipe/actions'),
    shape: 'invite',
    role: 'front_desk',
    permission: 'members.manage',
    denied: 'Você não tem permissão para convidar com esse papel.',
  },
  quartos: {
    load: () => import('@/app/(app)/[tenantSlug]/quartos/actions'),
    shape: 'result',
    role: 'front_desk',
    permission: 'settings.manage',
    denied: NO_SETTINGS,
  },
  'quartos/[roomId]/calendarios': {
    load: () => import('@/app/(app)/[tenantSlug]/quartos/[roomId]/calendarios/actions'),
    shape: 'result',
    // A Recepção vê os calendários, mas cadastrar, remover, sincronizar e gerar link é da gerência.
    role: 'front_desk',
    permission: 'settings.manage',
    denied: 'Só o dono ou o gerente podem mudar os calendários do quarto.',
  },
  tarifas: {
    load: () => import('@/app/(app)/[tenantSlug]/tarifas/actions'),
    shape: 'result',
    role: 'front_desk',
    permission: 'settings.manage',
    denied: NO_SETTINGS,
  },
  configuracoes: {
    load: () => import('@/app/(app)/[tenantSlug]/configuracoes/actions'),
    shape: 'result',
    role: 'front_desk',
    permission: 'settings.manage',
    denied: NO_SETTINGS,
  },
  'configuracoes/mensagens': {
    load: () => import('@/app/(app)/[tenantSlug]/configuracoes/mensagens/actions'),
    shape: 'result',
    role: 'front_desk',
    permission: 'settings.manage',
    denied: NO_SETTINGS,
  },
  'configuracoes/fnrh': {
    load: () => import('@/app/(app)/[tenantSlug]/configuracoes/fnrh/actions'),
    shape: 'result',
    role: 'front_desk',
    permission: 'settings.manage',
    denied: NO_SETTINGS,
  },
  'configuracoes/pagamentos': {
    load: () => import('@/app/(app)/[tenantSlug]/configuracoes/pagamentos/actions'),
    shape: 'result',
    // O gerente vê a tela (settings.manage), mas conectar e desconectar é só do dono.
    role: 'manager',
    permission: 'payments.connect',
    denied: 'Só o dono do hotel pode conectar ou desconectar o Mercado Pago.',
  },
  assinatura: {
    load: () => import('@/app/(app)/[tenantSlug]/assinatura/actions'),
    shape: 'result',
    // Todos veem o status, mas escolher plano e gerar o Pix é só do dono (billing.manage).
    role: 'front_desk',
    permission: 'billing.manage',
    denied: 'Só o dono do hotel pode gerenciar a assinatura.',
  },
  '(hoje)': {
    load: () => import('@/app/(app)/[tenantSlug]/(hoje)/actions'),
    shape: 'result',
    // Esconder os primeiros passos é de quem gerencia o hotel.
    role: 'front_desk',
    permission: 'settings.manage',
    denied: 'Só o dono ou o gerente podem mexer nos primeiros passos.',
  },
  mapa: {
    load: () => import('@/app/(app)/[tenantSlug]/mapa/actions'),
    shape: 'result',
    role: 'housekeeping',
    permission: 'reservations.write',
    denied: NO_RESERVATIONS,
  },
  reservas: {
    load: () => import('@/app/(app)/[tenantSlug]/reservas/actions'),
    shape: 'result',
    role: 'housekeeping',
    permission: 'reservations.write',
    denied: NO_RESERVATIONS,
  },
  'reservas/[code]': {
    load: () => import('@/app/(app)/[tenantSlug]/reservas/[code]/actions'),
    shape: 'result',
    // A Recepção pede reembolso, mas não aprova nem recusa. Lançar e estornar consumo
    // e a ficha do hóspede (Recepção pode) têm teste próprio com a Limpeza, abaixo.
    role: 'front_desk',
    permission: 'refunds.approve',
    denied: 'Só o gerente ou o dono podem aprovar ou recusar reembolsos.',
  },
  'reservas/[code]/dados': {
    load: () => import('@/app/(app)/[tenantSlug]/reservas/[code]/dados/actions'),
    shape: 'result',
    // Anonimizar dados de hóspede (LGPD) é do dono e do gerente; a Recepção não pode.
    role: 'front_desk',
    permission: 'guests.export_delete',
    denied: 'Só o dono ou o gerente podem exportar ou anonimizar dados de hóspedes.',
  },
  governanca: {
    load: () => import('@/app/(app)/[tenantSlug]/governanca/actions'),
    shape: 'result',
    // Os quatro papéis têm `housekeeping.update`: quem é recusado é quem não é do hotel
    // (teste próprio, abaixo, com um usuário sem vínculo).
    role: 'housekeeping',
    permission: 'housekeeping.update',
    denied: 'Você não tem permissão para mudar o status dos quartos.',
  },
} as const;

/** Módulos em que todo papel pode: a recusa vale para quem não é membro do hotel. */
const NON_MEMBER_MODULES = new Set<string>(['governanca']);

/** Actions de `reservas/[code]` que a Recepção pode usar: a recusa é testada com a Limpeza. */
const FRONT_DESK_ALLOWED = new Set([
  'createPaymentLinkAction',
  'addFolioItemAction',
  'voidFolioItemAction',
  'saveFichaAction',
  'addCompanionAction',
  'removeCompanionAction',
  'revealSensitiveAction',
  'saveSensitiveAction',
  'deleteSensitiveAction',
  'deleteDocumentAction',
  'issuePrecheckinLinkAction',
  'setWhatsappOptInAction',
  'sendPrecheckinMessageAction',
  'sendPaymentLinkMessageAction',
  // Cartão FNRH: enviar e reenviar (`frontdesk.operate`), "Não enviar" (`reservations.write`).
  'submitFnrhAction',
  'resubmitFnrhAction',
  'cancelFnrhSubmissionAction',
  'excludeFnrhGuestAction',
]);

const TENANT_APP = path.resolve(__dirname, '../../src/app/(app)/[tenantSlug]');

/** Segmentos (relativos ao hotel) que têm um `actions.ts`, em qualquer profundidade. */
function actionModulesOnDisk(dir = TENANT_APP, prefix = ''): string[] {
  const found: string[] = [];
  for (const entry of readdirSync(dir, { withFileTypes: true })) {
    if (entry.isFile() && entry.name === 'actions.ts') found.push(prefix.replace(/\/$/, ''));
    if (entry.isDirectory()) {
      found.push(...actionModulesOnDisk(path.join(dir, entry.name), `${prefix}${entry.name}/`));
    }
  }
  return found.sort();
}

it('todo actions.ts do hotel está na lista deste teste', () => {
  expect(actionModulesOnDisk()).toEqual(Object.keys(MODULES).sort());
});

it('nenhum actions.ts do hotel referencia a marca (só o script brand:set escreve brand_key)', () => {
  for (const name of actionModulesOnDisk()) {
    const source = readFileSync(path.join(TENANT_APP, name, 'actions.ts'), 'utf8');
    expect(source, `${name}/actions.ts`).not.toMatch(/brandKey|brand_key/);
  }
});

type AnyAction = (slug: string, prev: unknown, formData: FormData) => Promise<unknown>;

async function actionsOf(name: keyof typeof MODULES): Promise<Array<[string, AnyAction]>> {
  const entries = Object.entries(await MODULES[name].load());
  // "use server" só pode exportar funções async; qualquer outra coisa é um helper fora do lugar.
  for (const [key, value] of entries) {
    expect(typeof value, `${name}/actions.ts exporta "${key}", que não é action`).toBe('function');
  }
  return entries as Array<[string, AnyAction]>;
}

/** redirect() do Next lança um erro cujo digest carrega o destino. */
function redirectTarget(error: unknown): string | null {
  const digest = (error as { digest?: string } | null)?.digest ?? '';
  return digest.startsWith('NEXT_REDIRECT') ? (digest.split(';')[2] ?? '') : null;
}

const INVITEE = 'convidado-actions-auth@example.com';

/** Um formulário "bem preenchido" o bastante para passar de qualquer validação de forma. */
function plausibleForm(): FormData {
  const form = new FormData();
  const id = randomUUID();
  for (const key of [
    'id',
    'roomTypeId',
    'ratePlanId',
    'ruleId',
    'holidayId',
    'roomId',
    'stayId',
    'reservationId',
    'blockId',
    'requestId',
    'refundPaymentId',
    'paymentId',
    'itemId',
    'submissionId',
  ]) {
    form.set(key, id);
  }
  form.set('name', 'Teste');
  form.set('basePrice', '250,00');
  form.set('baseOccupancy', '2');
  form.set('maxOccupancy', '3');
  form.set('amount', '320,00');
  form.set('kind', 'WEEKEND');
  form.set('date', '2030-01-10');
  form.set('active', 'false');
  form.set('policy', 'FLEXIBLE');
  form.set('checkIn', '2030-01-10');
  form.set('checkOut', '2030-01-12');
  form.set('startDate', '2030-01-10');
  form.set('endDate', '2030-01-12');
  form.set('reason', 'Teste');
  form.set('email', INVITEE);
  form.set('role', 'housekeeping');
  // Nova reserva e pagamento (reservas/actions.ts).
  form.set('guest.name', 'Teste');
  for (const key of ['roomTypeId', 'roomId', 'ratePlanId']) form.set(`stays.0.${key}`, id);
  form.set('stays.0.checkIn', '2030-01-10');
  form.set('stays.0.checkOut', '2030-01-12');
  form.set('stays.0.adults', '2');
  form.set('stays.0.children', '0');
  form.set('method', 'CASH');
  form.set('expectedAmount', '3000');
  form.set('code', 'ABC234');
  form.set('confirmName', 'Teste');
  form.set('guestId', id);
  // Consumo na conta (reservas/[code]/actions.ts).
  form.set('description', 'Água mineral');
  form.set('quantity', '2');
  form.set('unitPrice', '12,00');
  return form;
}

describe.each(Object.keys(MODULES) as Array<keyof typeof MODULES>)('%s/actions.ts', (name) => {
  const PASSWORD = 'senha-super-segura';
  const tag = randomUUID().slice(0, 8);
  // `reservas/[code]` vira `reservas-code`: slug e e-mail só aceitam letras, números e hífen.
  const safeName = name.replace(/[^a-z0-9]+/g, '-').replace(/^-+|-+$/g, '');
  const slug = `actions-auth-${safeName}-${tag}`;
  let owner: pg.Client;
  const { role, permission, denied } = MODULES[name];
  const shape = SHAPES[MODULES[name].shape];
  let deniedHeaders: Headers;
  let housekeepingHeaders: Headers;
  let auditBefore: number;

  /** Audit do hotel e convites para o e-mail do formulário: recusa não grava nenhum. */
  async function writes(): Promise<{ audit: number; invitations: number }> {
    const { rows } = await owner.query<{ audit: number; invitations: number }>(
      `select
         (select count(*)::int from audit_log a join organization o on o.id = a.tenant_id
           where o.slug = $1) as audit,
         (select count(*)::int from invitation where email = $2) as invitations`,
      [slug, INVITEE],
    );
    return rows[0]!;
  }

  beforeAll(async () => {
    owner = new pg.Client(ownerUrl());
    await owner.connect();
    const { tenantId } = await registerHotel({
      acceptTerms: true,
      ownerName: 'Helena Prado',
      email: `actions-auth-${safeName}-${tag}@example.com`,
      password: PASSWORD,
      hotelName: `Pousada ${tag}`,
      slug,
    });
    async function headersFor(memberRole: Role) {
      const email = `actions-auth-${memberRole}-${safeName}-${tag}@example.com`;
      const res = await getAuth().api.signUpEmail({
        body: { name: 'Sem permissão', email, password: PASSWORD },
      });
      await owner.query(
        `insert into member (id, organization_id, user_id, role, created_at)
         values (gen_random_uuid(), $1, $2, $3, now())`,
        [tenantId, res.user.id, memberRole],
      );
      return signInHeaders(email, PASSWORD);
    }
    if (NON_MEMBER_MODULES.has(name)) {
      const email = `actions-auth-outsider-${safeName}-${tag}@example.com`;
      await getAuth().api.signUpEmail({
        body: { name: 'Sem vínculo', email, password: PASSWORD },
      });
      deniedHeaders = await signInHeaders(email, PASSWORD);
    } else {
      deniedHeaders = await headersFor(role);
    }
    if (name === 'reservas/[code]') housekeepingHeaders = await headersFor('housekeeping');
    auditBefore = (await writes()).audit;
  });

  afterAll(async () => {
    await deleteTenantBySlugAsOwner(owner, slug);
    await owner.query(`delete from "user" where email like $1`, [`actions-auth-%-${tag}@%`]);
    await owner.end();
    await db.$disconnect();
  });

  it('exporta ao menos uma action', async () => {
    expect((await actionsOf(name)).length).toBeGreaterThan(0);
  });

  it('sem sessão, toda action recusa (redirect para /entrar ou UnauthorizedError)', async () => {
    requestHeaders = new Headers();
    const before = await writes();
    for (const [key, action] of await actionsOf(name)) {
      let outcome: unknown;
      try {
        outcome = await action(slug, shape.prev, plausibleForm());
      } catch (error) {
        if (error instanceof UnauthorizedError) continue;
        const target = redirectTarget(error);
        expect(target, `${key}: lançou algo que não é recusa`).not.toBeNull();
        expect(target!.startsWith('/entrar'), `${key}: redirect para ${target}`).toBe(true);
        continue;
      }
      if (shape.refusedWithoutSession(outcome)) continue;
      throw new Error(`${key} não recusou sem sessão: ${JSON.stringify(outcome)}`);
    }
    expect(await writes()).toEqual(before);
  });

  it(`${NON_MEMBER_MODULES.has(name) ? 'quem não é do hotel' : `papel sem ${permission}`} recebe recusa e nada é gravado`, async () => {
    if (NON_MEMBER_MODULES.has(name)) {
      expect(can(role, permission), 'o papel pode; a recusa é por não ser membro').toBe(true);
    } else {
      expect(can(role, permission), `${role} não deveria ter ${permission}`).toBe(false);
    }
    requestHeaders = deniedHeaders;
    const before = await writes();
    for (const [key, action] of await actionsOf(name)) {
      if (name === 'reservas/[code]' && FRONT_DESK_ALLOWED.has(key)) continue;
      const result = await action(slug, shape.prev, plausibleForm());
      expect(shape.refusedResult(result, denied), `${key}: ${JSON.stringify(result)}`).toBe(true);
    }
    expect(await writes()).toEqual({ ...before, audit: auditBefore });
  });

  if (name === 'reservas/[code]') {
    it.each([...FRONT_DESK_ALLOWED])('%s recusa a governança sem gravar audit', async (key) => {
      requestHeaders = housekeepingHeaders;
      const actions = new Map(await actionsOf(name));
      const action = actions.get(key);
      expect(action).toBeTypeOf('function');
      const before = await writes();
      const result = await action!(slug, shape.prev, plausibleForm());
      expect(shape.refusedResult(result, NO_RESERVATIONS), JSON.stringify(result)).toBe(true);
      expect(await writes()).toEqual(before);
    });
  }
});

describe('hotel suspenso (D4)', () => {
  const PASSWORD = 'senha-super-segura';
  const tag = randomUUID().slice(0, 8);
  const slug = `actions-auth-suspenso-${tag}`;
  const SUSPENDED = 'Assinatura suspensa. Só o dono pode reativar, na página Assinatura.';
  let owner: pg.Client;
  let ownerHeaders: Headers;

  beforeAll(async () => {
    owner = new pg.Client(ownerUrl());
    await owner.connect();
    const email = `actions-auth-suspenso-${tag}@example.com`;
    const { tenantId } = await registerHotel({
      acceptTerms: true,
      ownerName: 'Helena Prado',
      email,
      password: PASSWORD,
      hotelName: `Pousada ${tag}`,
      slug,
    });
    await owner.query(`update tenant set status = 'SUSPENDED' where id = $1`, [tenantId]);
    ownerHeaders = await signInHeaders(email, PASSWORD);
  });

  afterAll(async () => {
    await deleteTenantBySlugAsOwner(owner, slug);
    await owner.query(`delete from "user" where email = $1`, [
      `actions-auth-suspenso-${tag}@example.com`,
    ]);
    await owner.end();
    await db.$disconnect();
  });

  it('a action recusada devolve a mensagem da suspensão, sem gravar nada', async () => {
    requestHeaders = ownerHeaders;
    const { createRoomTypeAction } = await MODULES.quartos.load();
    const result = await createRoomTypeAction(slug, null, plausibleForm());
    expect(result).toMatchObject({ ok: false, error: SUSPENDED });
    const { rows } = await owner.query<{ n: number }>(
      `select count(*)::int as n from room_type t join organization o on o.id = t.tenant_id
        where o.slug = $1`,
      [slug],
    );
    expect(rows[0]!.n).toBe(0);
  });

  it('a action liberada no suspenso (consumo) passa da guarda e chega ao serviço', async () => {
    requestHeaders = ownerHeaders;
    const { addFolioItemAction } = await MODULES['reservas/[code]'].load();
    const result = await addFolioItemAction(slug, null, plausibleForm());
    // A reserva do formulário não existe: a recusa é do serviço, não da assinatura.
    expect(result).toMatchObject({ ok: false });
    expect((result as { error?: string }).error).not.toBe(SUSPENDED);
  });
});

/**
 * Actions da administração da plataforma (`src/app/admin`): fora do hotel, sem papel. Sem sessão
 * e com um Dono de hotel fora de `PLATFORM_ADMIN_USER_IDS`, toda action responde `notFound()`
 * (igual à página) e nada é gravado.
 */
const ADMIN_APP = path.resolve(__dirname, '../../src/app/admin');
const ADMIN_MODULES = {
  assinaturas: () => import('@/app/admin/assinaturas/actions'),
} as const;

describe('admin: actions da plataforma', () => {
  const PASSWORD = 'senha-super-segura';
  const tag = randomUUID().slice(0, 8);
  const slug = `actions-auth-admin-${tag}`;
  const email = `actions-auth-admin-${tag}@example.com`;
  const savedAdmins = process.env.PLATFORM_ADMIN_USER_IDS;
  let owner: pg.Client;
  let ownerHeaders: Headers;
  let tenantId: string;

  async function writes(): Promise<{ audit: number; payments: number; trial: string }> {
    const { rows } = await owner.query<{ audit: number; payments: number; trial: string }>(
      `select (select count(*)::int from audit_log where tenant_id = $1) as audit,
              (select count(*)::int from subscription_payment where tenant_id = $1) as payments,
              (select trial_ends_at::text from tenant where id = $1) as trial`,
      [tenantId],
    );
    return rows[0]!;
  }

  function adminForm(): FormData {
    const form = new FormData();
    form.set('tenantId', tenantId);
    form.set('plan', 'POUSADA');
    form.set('billingCycle', 'MONTHLY');
    form.set('amount', '199,00');
    form.set('days', '10');
    form.set('on', 'true');
    return form;
  }

  beforeAll(async () => {
    owner = new pg.Client(ownerUrl());
    await owner.connect();
    ({ tenantId } = await registerHotel({
      acceptTerms: true,
      ownerName: 'Helena Prado',
      email,
      password: PASSWORD,
      hotelName: `Pousada ${tag}`,
      slug,
    }));
    ownerHeaders = await signInHeaders(email, PASSWORD);
    process.env.PLATFORM_ADMIN_USER_IDS = randomUUID();
  });

  afterAll(async () => {
    process.env.PLATFORM_ADMIN_USER_IDS = savedAdmins;
    await deleteTenantBySlugAsOwner(owner, slug);
    await owner.query(`delete from "user" where email = $1`, [email]);
    await owner.end();
    await db.$disconnect();
  });

  it('todo actions.ts da administração está na lista deste teste', () => {
    expect(actionModulesOnDisk(ADMIN_APP)).toEqual(Object.keys(ADMIN_MODULES).sort());
  });

  it.each(Object.keys(ADMIN_MODULES) as Array<keyof typeof ADMIN_MODULES>)(
    '%s: sem sessão e com Dono de hotel, toda action responde 404 e nada é gravado',
    async (name) => {
      const entries = Object.entries(await ADMIN_MODULES[name]()) as Array<
        [string, (prev: unknown, formData: FormData) => Promise<unknown>]
      >;
      expect(entries.length).toBeGreaterThan(0);
      const before = await writes();
      for (const headersCase of [new Headers(), ownerHeaders]) {
        requestHeaders = headersCase;
        for (const [key, action] of entries) {
          expect(typeof action, `${name}/actions.ts exporta "${key}"`).toBe('function');
          let digest = 'não lançou';
          try {
            await action(null, adminForm());
          } catch (error) {
            digest = (error as { digest?: string }).digest ?? String(error);
          }
          expect(digest, key).toBe('NEXT_HTTP_ERROR_FALLBACK;404');
        }
      }
      expect(await writes()).toEqual(before);
    },
  );
});
