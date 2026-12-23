import { randomUUID } from 'node:crypto';

import pg from 'pg';
import { afterAll, beforeAll, beforeEach, describe, expect, it, vi } from 'vitest';

// Server Actions leem headers() do request; aqui o request é simulado.
const IP = '203.0.113.44';
const requestHeaders = new Headers({ 'x-forwarded-for': `${IP}, 10.0.0.1` });
vi.mock('next/headers', () => ({ headers: async () => requestHeaders }));

import { requestPasswordResetAction } from '@/app/(auth)/esqueci-senha/actions';
import { resetPasswordAction } from '@/app/(auth)/redefinir-senha/actions';
import { registerHotel } from '@/modules/tenants/register-hotel';
import { getAuth } from '@/server/auth/auth';
import { db } from '@/server/db/client';
import { sentEmails } from '@/server/email/email';

import { signInHeaders } from '../setup/auth';
import { ownerUrl } from '../setup/db';
import { deleteTenantBySlugAsOwner } from '../setup/factories';

const OLD_PASSWORD = 'senha-antiga-123';
const DONE_MESSAGE = 'Se houver conta com esse e-mail, enviamos um link.';
const INVALID_LINK = 'Este link não vale mais. Peça outro.';
const RATE_LIMITED = 'Muitas tentativas. Tente novamente em alguns minutos.';

/** redirect() do Next lança um erro cujo digest carrega o destino. */
async function redirectTarget(run: () => Promise<unknown>): Promise<string> {
  try {
    await run();
  } catch (error) {
    const digest = (error as { digest?: string }).digest ?? '';
    if (digest.startsWith('NEXT_REDIRECT')) return digest.split(';')[2] ?? '';
    throw error;
  }
  throw new Error('esperava redirect');
}

function form(fields: Record<string, string>): FormData {
  const f = new FormData();
  for (const [k, v] of Object.entries(fields)) f.set(k, v);
  return f;
}

function tokenFromLastEmail(): string {
  const last = sentEmails.at(-1);
  if (!last) throw new Error('nenhum e-mail enviado');
  const match = /redefinir-senha\?token=([^\s"<]+)/.exec(last.text);
  if (!match?.[1]) throw new Error('e-mail sem link de redefinição');
  return decodeURIComponent(match[1]);
}

async function canSignIn(email: string, password: string): Promise<boolean> {
  try {
    await getAuth().api.signInEmail({ body: { email, password } });
    return true;
  } catch {
    return false;
  }
}

describe('esqueci minha senha', () => {
  let owner: pg.Client;
  const tag = randomUUID().slice(0, 8);
  const email = `reset-${tag}@example.com`;
  const slugs = [`reset-a-${tag}`, `reset-b-${tag}`];
  let userId: string;
  let tenantIds: string[];

  beforeAll(async () => {
    owner = new pg.Client(ownerUrl());
    await owner.connect();
    const a = await registerHotel({
      acceptTerms: true,
      ownerName: 'Lúcia Prado',
      email,
      password: OLD_PASSWORD,
      hotelName: `Pousada A ${tag}`,
      slug: slugs[0],
    });
    const b = await registerHotel({
      acceptTerms: true,
      ownerName: 'Outra Dona',
      email: `reset-b-${tag}@example.com`,
      password: OLD_PASSWORD,
      hotelName: `Pousada B ${tag}`,
      slug: slugs[1],
    });
    userId = a.userId;
    tenantIds = [a.tenantId, b.tenantId];
    // A mesma pessoa é Recepção no segundo hotel.
    await owner.query(
      `insert into member (id, organization_id, user_id, role, created_at)
       values ($1, $2, $3, 'front_desk', now())`,
      [randomUUID(), b.tenantId, userId],
    );
  });

  beforeEach(async () => {
    sentEmails.length = 0;
    await owner.query(`delete from rate_limit_hit where key like 'reset:%'`);
  });

  afterAll(async () => {
    for (const slug of slugs) await deleteTenantBySlugAsOwner(owner, slug);
    await owner.query(
      `delete from verification where value in (select id from "user" where email in ($1, $2))`,
      [email, `reset-b-${tag}@example.com`],
    );
    await owner.query(`delete from "user" where email in ($1, $2)`, [
      email,
      `reset-b-${tag}@example.com`,
    ]);
    await owner.query(`delete from rate_limit_hit where key like 'reset:%'`);
    await owner.end();
    await db.$disconnect();
    vi.restoreAllMocks();
  });

  it('e-mail sem conta responde igual e não envia nada', async () => {
    const state = await requestPasswordResetAction(
      {},
      form({ email: `ninguem-${tag}@example.com` }),
    );
    expect(state).toEqual({ done: true, message: DONE_MESSAGE });
    expect(sentEmails).toHaveLength(0);
  });

  it('e-mail inválido devolve erro de campo', async () => {
    const state = await requestPasswordResetAction({}, form({ email: 'nao-email' }));
    expect(state.done).toBeUndefined();
    expect(state.error).toBe('Informe um e-mail válido.');
  });

  it('conta existente recebe um link para /redefinir-senha com o token', async () => {
    const state = await requestPasswordResetAction({}, form({ email: email.toUpperCase() }));
    expect(state).toEqual({ done: true, message: DONE_MESSAGE });
    expect(sentEmails).toHaveLength(1);
    const message = sentEmails[0]!;
    expect(message.to).toBe(email);
    expect(message.subject).toBe('Redefinir sua senha do Phzm Hotel');
    expect(message.text).toContain('http://localhost:3000/redefinir-senha?token=');
    expect(message.html).toContain('http://localhost:3000/redefinir-senha?token=');
    // Nunca o link padrão do Better Auth (/api/auth/reset-password/...), que é 404.
    expect(message.text).not.toContain('/api/auth/');

    const { rows } = await owner.query<{ tenant_id: string; metadata: unknown }>(
      `select tenant_id, metadata from audit_log
        where action = 'auth.password_reset_requested' and actor_user_id = $1`,
      [userId],
    );
    expect(rows.map((r) => r.tenant_id).sort()).toEqual([...tenantIds].sort());
    for (const r of rows) expect(JSON.stringify(r.metadata)).not.toContain('@');
  });

  it('token válido troca a senha, derruba as sessões e só vale uma vez', async () => {
    const otherSession = await signInHeaders(email, OLD_PASSWORD);
    expect(await getAuth().api.getSession({ headers: otherSession })).not.toBeNull();

    await requestPasswordResetAction({}, form({ email }));
    const token = tokenFromLastEmail();
    const newPassword = 'senha-nova-1'; // 12 caracteres

    // Senha curta: erro de campo, o token continua valendo.
    const short = await resetPasswordAction({}, form({ token, password: '123456789' }));
    expect(short.fieldError).toBe('A senha precisa ter de 10 a 128 caracteres.');

    const target = await redirectTarget(() =>
      resetPasswordAction({}, form({ token, password: newPassword })),
    );
    expect(target).toBe('/entrar?senha=redefinida');

    expect(await canSignIn(email, newPassword)).toBe(true);
    expect(await canSignIn(email, OLD_PASSWORD)).toBe(false);
    expect(await getAuth().api.getSession({ headers: otherSession })).toBeNull();

    // Review Focus 4: o mesmo link outra vez não muda a senha de novo.
    const again = await resetPasswordAction({}, form({ token, password: 'outra-senha-99' }));
    expect(again.error).toBe(INVALID_LINK);
    expect(await canSignIn(email, newPassword)).toBe(true);
    expect(await canSignIn(email, 'outra-senha-99')).toBe(false);

    const { rows } = await owner.query<{ tenant_id: string; metadata: unknown }>(
      `select tenant_id, metadata from audit_log
        where action = 'auth.password_reset_completed' and actor_user_id = $1`,
      [userId],
    );
    expect(rows.map((r) => r.tenant_id).sort()).toEqual([...tenantIds].sort());
    for (const r of rows) expect(JSON.stringify(r.metadata)).not.toContain('@');
  });

  it('redefinir com um link invalida os outros links ainda válidos do mesmo usuário', async () => {
    await requestPasswordResetAction({}, form({ email }));
    const first = tokenFromLastEmail();
    await requestPasswordResetAction({}, form({ email }));
    const second = tokenFromLastEmail();
    expect(second).not.toBe(first);
    // O link de outra pessoa não é afetado.
    const otherEmail = `reset-b-${tag}@example.com`;
    await requestPasswordResetAction({}, form({ email: otherEmail }));
    const otherToken = tokenFromLastEmail();

    const target = await redirectTarget(() =>
      resetPasswordAction({}, form({ token: second, password: 'senha-do-segundo-1' })),
    );
    expect(target).toBe('/entrar?senha=redefinida');

    const stale = await resetPasswordAction({}, form({ token: first, password: 'senha-tomada-1' }));
    expect(stale.error).toBe(INVALID_LINK);
    expect(await canSignIn(email, 'senha-tomada-1')).toBe(false);
    expect(await canSignIn(email, 'senha-do-segundo-1')).toBe(true);

    const { rows } = await owner.query<{ n: number }>(
      `select count(*)::int as n from verification
        where identifier like 'reset-password:%' and value = $1`,
      [userId],
    );
    expect(rows[0]!.n).toBe(0);
    const other = await owner.query<{ n: number }>(
      `select count(*)::int as n from verification where identifier = $1`,
      [`reset-password:${otherToken}`],
    );
    expect(other.rows[0]!.n).toBe(1);
  });

  it('link vencido ou inventado não vale', async () => {
    const invented = await resetPasswordAction(
      {},
      form({ token: 'token-inventado', password: 'senha-qualquer-1' }),
    );
    expect(invented.error).toBe(INVALID_LINK);

    await requestPasswordResetAction({}, form({ email }));
    const token = tokenFromLastEmail();
    await owner.query(
      `update verification set expires_at = now() - interval '1 minute' where identifier = $1`,
      [`reset-password:${token}`],
    );
    const expired = await resetPasswordAction({}, form({ token, password: 'senha-vencida-1' }));
    expect(expired.error).toBe(INVALID_LINK);
    expect(await canSignIn(email, 'senha-vencida-1')).toBe(false);
  });

  it('o 4º pedido para o mesmo e-mail na mesma hora é recusado', async () => {
    for (let i = 0; i < 3; i++) {
      const ok = await requestPasswordResetAction({}, form({ email }));
      expect(ok.done).toBe(true);
    }
    expect(sentEmails).toHaveLength(3);
    const fourth = await requestPasswordResetAction({}, form({ email }));
    expect(fourth.done).toBeUndefined();
    expect(fourth.error).toBe(RATE_LIMITED);
    expect(sentEmails).toHaveLength(3);
  });

  it('o 11º pedido do mesmo IP na mesma hora é recusado', async () => {
    for (let i = 0; i < 10; i++) {
      const ok = await requestPasswordResetAction(
        {},
        form({ email: `ip-${i}-${tag}@example.com` }),
      );
      expect(ok.done).toBe(true);
    }
    const eleventh = await requestPasswordResetAction(
      {},
      form({ email: `ip-11-${tag}@example.com` }),
    );
    expect(eleventh.error).toBe(RATE_LIMITED);
  });
});
