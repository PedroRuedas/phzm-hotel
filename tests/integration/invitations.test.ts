import pg from 'pg';
import { afterAll, beforeAll, beforeEach, describe, expect, it } from 'vitest';

import {
  InvitationExpiredError,
  InvitationNotPendingError,
  acceptInvitation,
  inviteMember,
} from '@/modules/invitations/invitations';
import { registerHotel } from '@/modules/tenants/register-hotel';
import { getAuth } from '@/server/auth/auth';
import { ForbiddenError } from '@/server/auth/errors';
import { db } from '@/server/db/client';
import { sentEmails } from '@/server/email/email';

import { signInHeaders } from '../setup/auth';
import { ownerUrl } from '../setup/db';

const PASSWORD = 'senha-super-segura';
let owner: pg.Client;

beforeAll(async () => {
  owner = new pg.Client(ownerUrl());
  await owner.connect();
});

afterAll(async () => {
  await owner.end();
  await db.$disconnect();
});

beforeEach(() => {
  sentEmails.length = 0;
});

async function hotel(tag: string) {
  const email = `${tag}@example.com`;
  const result = await registerHotel({
    acceptTerms: true,
    ownerName: 'Maria Souza',
    email,
    password: PASSWORD,
    hotelName: `Hotel ${tag}`,
    slug: `hotel-${tag}`,
  });
  return { ...result, email, headers: await signInHeaders(email, PASSWORD) };
}

async function newUser(tag: string, tenantId?: string, role?: string) {
  const email = `${tag}@example.com`;
  const res = await getAuth().api.signUpEmail({ body: { name: tag, email, password: PASSWORD } });
  if (tenantId && role) {
    await owner.query(
      `insert into member (id, organization_id, user_id, role, created_at) values (gen_random_uuid(), $1, $2, $3, now())`,
      [tenantId, res.user.id, role],
    );
  }
  return { userId: res.user.id, email, headers: await signInHeaders(email, PASSWORD) };
}

describe('team invitations', () => {
  it('manager invites front_desk → email sent containing accept link', async () => {
    const h = await hotel('inv-a');
    const manager = await newUser('inv-a-mgr', h.tenantId, 'manager');

    const { invitationId } = await inviteMember(manager.headers, h.slug, {
      email: 'Nova.Recepcao@Example.com',
      role: 'front_desk',
    });

    expect(sentEmails).toHaveLength(1);
    const mail = sentEmails[0]!;
    expect(mail.to).toBe('nova.recepcao@example.com');
    expect(mail.subject).toBe('Você foi convidado para Hotel inv-a no Phzm Hotel');
    const link = `http://localhost:3000/convite/${invitationId}`;
    expect(mail.html).toContain(link);
    expect(mail.text).toContain(link);
    expect(mail.text).toContain('Recepção');

    const audit = await owner.query(
      `select actor_user_id, entity, entity_id, metadata from audit_log where tenant_id = $1 and action = 'member.invited'`,
      [h.tenantId],
    );
    expect(audit.rows).toHaveLength(1);
    expect(audit.rows[0]).toMatchObject({
      actor_user_id: manager.userId,
      entity: 'invitation',
      entity_id: invitationId,
      metadata: { email: 'nova.recepcao@example.com', role: 'front_desk' },
    });

    const inv = await owner.query(`select expires_at, created_at from invitation where id = $1`, [
      invitationId,
    ]);
    const days =
      (new Date(inv.rows[0].expires_at).getTime() - new Date(inv.rows[0].created_at).getTime()) /
      86_400_000;
    expect(days).toBeGreaterThan(6.99);
    expect(days).toBeLessThan(7.01);
  });

  it('manager cannot invite owner → ForbiddenError', async () => {
    const h = await hotel('inv-b');
    const manager = await newUser('inv-b-mgr', h.tenantId, 'manager');
    await expect(
      inviteMember(manager.headers, h.slug, { email: 'x@example.com', role: 'owner' }),
    ).rejects.toBeInstanceOf(ForbiddenError);
    expect(sentEmails).toHaveLength(0);
  });

  it('front_desk cannot invite → ForbiddenError', async () => {
    const h = await hotel('inv-c');
    const fd = await newUser('inv-c-fd', h.tenantId, 'front_desk');
    await expect(
      inviteMember(fd.headers, h.slug, { email: 'x@example.com', role: 'housekeeping' }),
    ).rejects.toBeInstanceOf(ForbiddenError);
    expect(sentEmails).toHaveLength(0);
  });

  it('accept by matching email → member with role front_desk', async () => {
    const h = await hotel('inv-d');
    const invitee = await newUser('inv-d-new');
    const { invitationId } = await inviteMember(h.headers, h.slug, {
      email: invitee.email,
      role: 'front_desk',
    });

    await expect(acceptInvitation(invitee.headers, invitationId)).resolves.toEqual({
      tenantSlug: h.slug,
    });

    const member = await owner.query(
      `select role from member where organization_id = $1 and user_id = $2`,
      [h.tenantId, invitee.userId],
    );
    expect(member.rows).toEqual([{ role: 'front_desk' }]);
    const audit = await owner.query(
      `select actor_user_id, entity from audit_log where tenant_id = $1 and action = 'member.joined'`,
      [h.tenantId],
    );
    expect(audit.rows).toEqual([{ actor_user_id: invitee.userId, entity: 'member' }]);
  });

  it('accept by different email → ForbiddenError', async () => {
    const h = await hotel('inv-e');
    const intruder = await newUser('inv-e-intruder');
    const { invitationId } = await inviteMember(h.headers, h.slug, {
      email: 'someone-else@example.com',
      role: 'housekeeping',
    });
    await expect(acceptInvitation(intruder.headers, invitationId)).rejects.toBeInstanceOf(
      ForbiddenError,
    );
    const member = await owner.query(`select 1 from member where user_id = $1`, [intruder.userId]);
    expect(member.rows).toHaveLength(0);
  });

  it('expired invitation (clock +8d) → InvitationExpiredError', async () => {
    const h = await hotel('inv-f');
    const invitee = await newUser('inv-f-new');
    const { invitationId } = await inviteMember(h.headers, h.slug, {
      email: invitee.email,
      role: 'front_desk',
    });
    // Simula o relógio +8 dias recuando a data de expiração (sem mock de tempo da biblioteca).
    await owner.query(`update invitation set expires_at = now() - interval '1 day' where id = $1`, [
      invitationId,
    ]);
    await expect(acceptInvitation(invitee.headers, invitationId)).rejects.toBeInstanceOf(
      InvitationExpiredError,
    );
  });

  it('accept twice → second fails', async () => {
    const h = await hotel('inv-g');
    const invitee = await newUser('inv-g-new');
    const { invitationId } = await inviteMember(h.headers, h.slug, {
      email: invitee.email,
      role: 'housekeeping',
    });
    await acceptInvitation(invitee.headers, invitationId);
    await expect(acceptInvitation(invitee.headers, invitationId)).rejects.toBeInstanceOf(
      InvitationNotPendingError,
    );
  });

  it('re-inviting a pending address works and cancels the old invitation (send failure is retryable) — I4', async () => {
    const h = await hotel('inv-re');
    const first = await inviteMember(h.headers, h.slug, {
      email: 'retry@example.com',
      role: 'front_desk',
    });
    const second = await inviteMember(h.headers, h.slug, {
      email: 'retry@example.com',
      role: 'front_desk',
    });
    expect(second.invitationId).not.toBe(first.invitationId);
    const { rows } = await owner.query<{ id: string; status: string }>(
      'select id, status from invitation where email = $1 order by created_at',
      ['retry@example.com'],
    );
    expect(rows.find((r) => r.id === first.invitationId)?.status).toBe('canceled');
    expect(rows.find((r) => r.id === second.invitationId)?.status).toBe('pending');
    expect(sentEmails).toHaveLength(2);
  });

  it('owner can invite owner', async () => {
    const h = await hotel('inv-oo');
    const { invitationId } = await inviteMember(h.headers, h.slug, {
      email: 'co-owner@example.com',
      role: 'owner',
    });
    const { rows } = await owner.query<{ role: string; status: string }>(
      'select role, status from invitation where id = $1',
      [invitationId],
    );
    expect(rows).toEqual([{ role: 'owner', status: 'pending' }]);
  });

  it('re-invite writes invitation.canceled audit for the replaced invitation', async () => {
    const h = await hotel('inv-rc');
    const first = await inviteMember(h.headers, h.slug, {
      email: 'again@example.com',
      role: 'front_desk',
    });
    const second = await inviteMember(h.headers, h.slug, {
      email: 'Again@Example.com',
      role: 'manager',
    });

    const { rows } = await owner.query<{
      actor_user_id: string;
      entity: string;
      entity_id: string;
      metadata: unknown;
    }>(
      `select actor_user_id, entity, entity_id, metadata from audit_log
       where tenant_id = $1 and action = 'member.invitation_canceled'`,
      [h.tenantId],
    );
    expect(rows).toHaveLength(1);
    expect(rows[0]).toMatchObject({
      actor_user_id: h.userId,
      entity: 'invitation',
      entity_id: first.invitationId,
      metadata: { email: 'again@example.com', replacedBy: second.invitationId },
    });
  });
});
