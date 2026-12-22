import { createHash, randomUUID } from 'node:crypto';
import { readdirSync, readFileSync } from 'node:fs';
import path from 'node:path';

import pg from 'pg';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';

import { appUrl, ownerUrl } from '../setup/db';
import { createTenantAsOwner, deleteTenantAsOwner } from '../setup/factories';

let owner: pg.Client;
let app: pg.Client;
const tenants: string[] = [];

const TABLES = [
  'reservation_guest',
  'guest_document',
  'guest_sensitive',
  'fnrh_connection',
  'fnrh_submission',
  'message_log',
];

const MIGRATIONS_DIR = path.join(process.cwd(), 'prisma', 'migrations');
const FASE5B_SUFFIX = '_fase5b_documentos_mensagens_fnrh';

async function asTenant<T>(tenantId: string, fn: (c: pg.Client) => Promise<T>): Promise<T> {
  await app.query('begin');
  try {
    await app.query(`select set_config('app.tenant_id', $1, true)`, [tenantId]);
    const r = await fn(app);
    await app.query('commit');
    return r;
  } catch (err) {
    await app.query('rollback');
    throw err;
  }
}

function fase5bSql(): string {
  const name = readdirSync(MIGRATIONS_DIR).find((d) => d.endsWith(FASE5B_SUFFIX));
  if (!name) throw new Error('migração fase5b não encontrada');
  return readFileSync(path.join(MIGRATIONS_DIR, name, 'migration.sql'), 'utf8');
}

/** Trecho da migração entre `-- fase5b:<marker>:begin` e `-- fase5b:<marker>:end`. */
function block(marker: string): string {
  const re = new RegExp(`-- fase5b:${marker}:begin[^\\n]*\\n([\\s\\S]*?)-- fase5b:${marker}:end`);
  const m = re.exec(fase5bSql());
  if (!m) throw new Error(`marcadores ${marker} não encontrados`);
  return m[1]!;
}

/** Roda `fn` numa transação do owner e desfaz tudo no fim (o trecho reexecutado vale o banco todo). */
async function ownerRolledBack(fn: () => Promise<void>): Promise<void> {
  await owner.query('begin');
  try {
    await fn();
  } finally {
    await owner.query('rollback');
  }
}

async function insertGuest(
  c: pg.Client,
  tenantId: string,
  fields: { gender?: string; nationalityType?: string; nationalityCountry?: string } = {},
): Promise<string> {
  const id = randomUUID();
  await c.query(
    `insert into guest (id, tenant_id, name, gender, nationality_type, nationality_country)
     values ($1, $2, 'Hóspede', $3, $4, $5)`,
    [
      id,
      tenantId,
      fields.gender ?? null,
      fields.nationalityType ?? null,
      fields.nationalityCountry ?? null,
    ],
  );
  return id;
}

async function insertReservation(
  c: pg.Client,
  tenantId: string,
  guestId: string,
  travelReason: string | null = null,
): Promise<string> {
  const id = randomUUID();
  await c.query(
    `insert into reservation (id, tenant_id, code, guest_id, channel, status, total, policy_snapshot, travel_reason)
     values ($1, $2, $3, $4, 'DESK', 'CONFIRMED', 10000, '{}', $5)`,
    [id, tenantId, randomUUID().slice(0, 6).toUpperCase(), guestId, travelReason],
  );
  return id;
}

/** Hotel com um hóspede, uma reserva (sem linha de reservation_guest) e uma linha em cada tabela. */
async function hotel() {
  const t = await createTenantAsOwner(owner, { slug: `f5b-${randomUUID().slice(0, 8)}` });
  tenants.push(t.id);
  const guestId = await insertGuest(owner, t.id);
  const reservationId = await insertReservation(owner, t.id, guestId);
  await owner.query(
    `insert into reservation_guest (id, tenant_id, reservation_id, guest_id, is_primary, position)
     values (gen_random_uuid(), $1, $2, $3, true, 0)`,
    [t.id, reservationId, guestId],
  );
  await owner.query(
    `insert into guest_document (id, tenant_id, guest_id, reservation_id, kind, mime, size_bytes, consent_version)
     values (gen_random_uuid(), $1, $2, $3, 'FRONT', 'image/jpeg', 100, 'v1')`,
    [t.id, guestId, reservationId],
  );
  await owner.query(
    `insert into guest_sensitive (guest_id, tenant_id, consent_version, consent_at, source, consented_by, updated_at)
     values ($1, $2, 'v1', now(), 'DESK', 'DESK', now())`,
    [guestId, t.id],
  );
  await owner.query(
    `insert into fnrh_connection (tenant_id, user_enc, key_enc, requester_cpf_enc, requester_cpf_last4, status, connected_by_user_id, updated_at)
     values ($1, 'u', 'k', 'c', '1234', 'CONNECTED', 'user-1', now())`,
    [t.id],
  );
  await owner.query(
    `insert into fnrh_submission (id, tenant_id, reservation_id, operation, idempotency_key, updated_at)
     values (gen_random_uuid(), $1, $2, 'REGISTER', $3, now())`,
    [t.id, reservationId, `${reservationId}:REGISTER:-`],
  );
  const wamid = `wamid.${randomUUID()}`;
  await owner.query(
    `insert into message_log (id, tenant_id, reservation_id, guest_id, channel, template, idempotency_key, provider_message_id)
     values (gen_random_uuid(), $1, $2, $3, 'WHATSAPP', 'reserva_confirmada', $4, $5)`,
    [t.id, reservationId, guestId, `reserva_confirmada:${reservationId}:WHATSAPP`, wamid],
  );
  return { tenantId: t.id, guestId, reservationId, wamid };
}

beforeAll(async () => {
  owner = new pg.Client({ connectionString: ownerUrl() });
  app = new pg.Client({ connectionString: appUrl() });
  await owner.connect();
  await app.connect();
});

afterAll(async () => {
  for (const id of tenants) await deleteTenantAsOwner(owner, id);
  await owner.end();
  await app.end();
});

describe('Fase 5B: tabelas novas, RLS, funções e dados da migração', () => {
  it('as seis tabelas de hotel têm RLS ENABLE e FORCE e a política tenant_isolation', async () => {
    const { rows } = await owner.query<{
      relname: string;
      relrowsecurity: boolean;
      relforcerowsecurity: boolean;
      policies: number;
    }>(
      `select c.relname, c.relrowsecurity, c.relforcerowsecurity,
              (select count(*)::int from pg_policies p
                where p.tablename = c.relname and p.policyname = 'tenant_isolation') as policies
         from pg_class c
        where c.relname = any($1) and c.relkind = 'r'
        order by c.relname`,
      [TABLES],
    );
    expect(rows).toEqual(
      TABLES.slice()
        .sort()
        .map((relname) => ({
          relname,
          relrowsecurity: true,
          relforcerowsecurity: true,
          policies: 1,
        })),
    );
  });

  it('um hotel não lê linhas das tabelas novas de outro hotel', async () => {
    const a = await hotel();
    await hotel();
    for (const table of TABLES) {
      const { rows } = await asTenant(a.tenantId, (c) =>
        c.query<{ tenant_id: string }>(`select tenant_id from ${table}`),
      );
      expect(rows.map((r) => r.tenant_id)).toEqual([a.tenantId]);
    }
  });

  it('o papel da aplicação não lê as tabelas novas sem contexto de hotel', async () => {
    await hotel();
    for (const table of TABLES) {
      const r = await app.query(`select 1 from ${table}`);
      expect(r.rowCount).toBe(0);
    }
  });

  it('inserir com o id de outro hotel é recusado pela RLS (42501)', async () => {
    const a = await hotel();
    const b = await hotel();
    const otherGuest = await insertGuest(owner, b.tenantId);
    const inserts: [string, unknown[]][] = [
      [
        `insert into reservation_guest (id, tenant_id, reservation_id, guest_id, position)
         values (gen_random_uuid(), $1, $2, $3, 1)`,
        [b.tenantId, b.reservationId, otherGuest],
      ],
      [
        `insert into guest_document (id, tenant_id, reservation_id, kind, mime, size_bytes, consent_version)
         values (gen_random_uuid(), $1, $2, 'BACK', 'image/png', 1, 'v1')`,
        [b.tenantId, b.reservationId],
      ],
      [
        `insert into guest_sensitive (guest_id, tenant_id, consent_version, consent_at, source, consented_by, updated_at)
         values ($2, $1, 'v1', now(), 'DESK', 'DESK', now())`,
        [b.tenantId, otherGuest],
      ],
      [
        `insert into fnrh_connection (tenant_id, user_enc, key_enc, requester_cpf_enc, requester_cpf_last4, status, connected_by_user_id, updated_at)
         values ($1, 'u', 'k', 'c', '1234', 'CONNECTED', 'u', now())`,
        [b.tenantId],
      ],
      [
        `insert into fnrh_submission (id, tenant_id, reservation_id, operation, idempotency_key, updated_at)
         values (gen_random_uuid(), $1, $2, 'CHECKOUT', 'x-' || gen_random_uuid(), now())`,
        [b.tenantId, b.reservationId],
      ],
      [
        `insert into message_log (id, tenant_id, channel, template, idempotency_key)
         values (gen_random_uuid(), $1, 'EMAIL', 't', 'x-' || gen_random_uuid())`,
        [b.tenantId],
      ],
    ];
    for (const [sql, params] of inserts) {
      await expect(asTenant(a.tenantId, (c) => c.query(sql, params))).rejects.toMatchObject({
        code: '42501',
      });
    }
  });

  it('as FKs compostas só aceitam reserva do mesmo hotel (23503)', async () => {
    const a = await hotel();
    const b = await hotel();
    const statements: [string, unknown[]][] = [
      [
        `insert into reservation_guest (id, tenant_id, reservation_id, guest_id, position)
         values (gen_random_uuid(), $1, $2, $3, 1)`,
        [a.tenantId, b.reservationId, a.guestId],
      ],
      [
        `insert into guest_document (id, tenant_id, reservation_id, kind, mime, size_bytes, consent_version)
         values (gen_random_uuid(), $1, $2, 'FRONT', 'image/jpeg', 1, 'v1')`,
        [a.tenantId, b.reservationId],
      ],
      [
        `insert into fnrh_submission (id, tenant_id, reservation_id, operation, idempotency_key, updated_at)
         values (gen_random_uuid(), $1, $2, 'REGISTER', 'x-' || gen_random_uuid(), now())`,
        [a.tenantId, b.reservationId],
      ],
      [
        `insert into message_log (id, tenant_id, reservation_id, channel, template, idempotency_key)
         values (gen_random_uuid(), $1, $2, 'EMAIL', 't', 'x-' || gen_random_uuid())`,
        [a.tenantId, b.reservationId],
      ],
    ];
    for (const [sql, params] of statements) {
      await expect(owner.query(sql, params)).rejects.toMatchObject({ code: '23503' });
    }
  });

  it('chave de idempotência repetida no mesmo hotel e segundo principal são recusados (23505)', async () => {
    const a = await hotel();
    await expect(
      owner.query(
        `insert into message_log (id, tenant_id, channel, template, idempotency_key)
         values (gen_random_uuid(), $1, 'WHATSAPP', 't', $2)`,
        [a.tenantId, `reserva_confirmada:${a.reservationId}:WHATSAPP`],
      ),
    ).rejects.toMatchObject({ code: '23505' });
    await expect(
      owner.query(
        `insert into fnrh_submission (id, tenant_id, reservation_id, operation, idempotency_key, updated_at)
         values (gen_random_uuid(), $1, $2, 'REGISTER', $3, now())`,
        [a.tenantId, a.reservationId, `${a.reservationId}:REGISTER:-`],
      ),
    ).rejects.toMatchObject({ code: '23505' });
    const companion = await insertGuest(owner, a.tenantId);
    await expect(
      owner.query(
        `insert into reservation_guest (id, tenant_id, reservation_id, guest_id, is_primary, position)
         values (gen_random_uuid(), $1, $2, $3, true, 1)`,
        [a.tenantId, a.reservationId, companion],
      ),
    ).rejects.toMatchObject({ code: '23505' });
    // Acompanhante (não principal) entra normalmente.
    await owner.query(
      `insert into reservation_guest (id, tenant_id, reservation_id, guest_id, is_primary, position)
       values (gen_random_uuid(), $1, $2, $3, false, 1)`,
      [a.tenantId, a.reservationId, companion],
    );
  });

  it('o app só lê fnrh_domain e não acessa whatsapp_suppression (42501)', async () => {
    await expect(
      app.query(`insert into fnrh_domain (domain, code, label) values ('x', 'Y', 'Y')`),
    ).rejects.toMatchObject({ code: '42501' });
    await expect(app.query(`update fnrh_domain set label = 'x'`)).rejects.toMatchObject({
      code: '42501',
    });
    await expect(app.query('select * from whatsapp_suppression')).rejects.toMatchObject({
      code: '42501',
    });
    const r = await app.query(`select count(*)::int as n from fnrh_domain`);
    expect(r.rows[0].n).toBeGreaterThan(0);
  });

  it('fnrh_domain vem semeado com os domínios do manual v2.1', async () => {
    const { rows } = await owner.query<{ domain: string; n: number }>(
      `select domain, count(*)::int as n from fnrh_domain where active group by domain order by domain`,
    );
    expect(Object.fromEntries(rows.map((r) => [r.domain, r.n]))).toEqual({
      'fnrh/meios_transporte': 8,
      'fnrh/motivos_viagem': 8,
      'hospedes/situacoes': 7,
      'pessoas/generos': 4,
      'pessoas/opcao_deficiencia': 3,
      'pessoas/racas': 6,
      'pessoas/tipos_deficiencia': 5,
      'pessoas/tipos_documento': 2,
      'reservas/situacoes': 5,
    });
    const genders = await owner.query<{ code: string; label: string }>(
      `select code, label from fnrh_domain where domain = 'pessoas/generos' order by code`,
    );
    expect(genders.rows).toEqual(
      ['HOMEM', 'MULHER', 'NAOINFORMADO', 'OUTRO'].map((code) => ({ code, label: code })),
    );
  });

  it('message_log_lookup devolve só o hotel e o id da mensagem', async () => {
    const a = await hotel();
    await hotel();
    const found = await app.query('select * from public.message_log_lookup($1)', [a.wamid]);
    expect(found.rows).toHaveLength(1);
    expect(found.rows[0].tenant_id).toBe(a.tenantId);
    expect(Object.keys(found.rows[0]).sort()).toEqual(['id', 'tenant_id']);
    const none = await app.query('select * from public.message_log_lookup($1)', ['wamid.nada']);
    expect(none.rowCount).toBe(0);
  });

  it('whatsapp_inbound_lookup devolve o hotel e o hóspede da última mensagem ao número', async () => {
    const a = await hotel();
    const b = await hotel();
    const h = `hash-${randomUUID()}`;
    await owner.query(
      `insert into message_log (id, tenant_id, guest_id, channel, template, idempotency_key, to_lookup, created_at)
       values (gen_random_uuid(), $1, $2, 'WHATSAPP', 't', $3, $4, now() - interval '1 day')`,
      [a.tenantId, a.guestId, `k-${randomUUID()}`, h],
    );
    await owner.query(
      `insert into message_log (id, tenant_id, guest_id, channel, template, idempotency_key, to_lookup)
       values (gen_random_uuid(), $1, $2, 'WHATSAPP', 't', $3, $4)`,
      [b.tenantId, b.guestId, `k-${randomUUID()}`, h],
    );
    const r = await app.query('select * from public.whatsapp_inbound_lookup($1)', [h]);
    expect(r.rows).toEqual([{ tenant_id: b.tenantId, guest_id: b.guestId }]);
    const none = await app.query('select * from public.whatsapp_inbound_lookup($1)', ['nada']);
    expect(none.rowCount).toBe(0);
  });

  it('whatsapp_suppress cancela o WhatsApp na fila de todos os hotéis; unsuppress desfaz', async () => {
    const a = await hotel();
    const b = await hotel();
    const h = `hash-${randomUUID()}`;
    const insert = (tenantId: string, guestId: string, channel: string, status: string) =>
      owner.query<{ id: string }>(
        `insert into message_log (id, tenant_id, guest_id, channel, template, status, idempotency_key, to_lookup)
         values (gen_random_uuid(), $1, $2, $3, 't', $4, $5, $6) returning id`,
        [tenantId, guestId, channel, status, `k-${randomUUID()}`, h],
      );
    const qa = (await insert(a.tenantId, a.guestId, 'WHATSAPP', 'QUEUED')).rows[0]!.id;
    const qb = (await insert(b.tenantId, b.guestId, 'WHATSAPP', 'QUEUED')).rows[0]!.id;
    const email = (await insert(a.tenantId, a.guestId, 'EMAIL', 'QUEUED')).rows[0]!.id;
    const sent = (await insert(b.tenantId, b.guestId, 'WHATSAPP', 'SENT')).rows[0]!.id;

    await app.query('select public.whatsapp_suppress($1)', [h]);
    await app.query('select public.whatsapp_suppress($1)', [h]); // repetir não falha

    const { rows } = await owner.query<{ id: string; status: string }>(
      'select id, status from message_log where id = any($1)',
      [[qa, qb, email, sent]],
    );
    const status = Object.fromEntries(rows.map((r) => [r.id, r.status]));
    expect(status).toEqual({
      [qa]: 'CANCELLED',
      [qb]: 'CANCELLED',
      [email]: 'QUEUED',
      [sent]: 'SENT',
    });
    const on = await app.query('select public.whatsapp_is_suppressed($1) as s', [h]);
    expect(on.rows[0].s).toBe(true);

    await app.query('select public.whatsapp_unsuppress($1)', [h]);
    const off = await app.query('select public.whatsapp_is_suppressed($1) as s', [h]);
    expect(off.rows[0].s).toBe(false);
  });

  it('o mapa de códigos leva os códigos da 5A aos oficiais e não mexe no que não tem par', async () => {
    const t = await createTenantAsOwner(owner, { slug: `f5b-map-${randomUUID().slice(0, 8)}` });
    tenants.push(t.id);
    const fem = await insertGuest(owner, t.id, { gender: 'FEMININO' });
    const nb = await insertGuest(owner, t.id, { gender: 'NAO_BINARIO' });
    const br = await insertGuest(owner, t.id, { nationalityType: 'BRASILEIRO' });
    const ar = await insertGuest(owner, t.id, {
      nationalityType: 'ESTRANGEIRO',
      nationalityCountry: 'AR',
    });
    const lazer = await insertReservation(owner, t.id, fem, 'LAZER');
    const outro = await insertReservation(owner, t.id, nb, 'OUTRO');

    await ownerRolledBack(async () => {
      await owner.query(block('domain-map'));
      const guests = await owner.query<{ id: string; gender: string | null; nc: string | null }>(
        'select id, gender, nationality_country as nc from guest where id = any($1)',
        [[fem, nb, br, ar]],
      );
      const g = Object.fromEntries(guests.rows.map((r) => [r.id, r]));
      expect(g[fem]!.gender).toBe('MULHER');
      expect(g[nb]!.gender).toBe('OUTRO');
      expect(g[br]!.nc).toBe('BR');
      expect(g[ar]!.nc).toBe('AR');
      const res = await owner.query<{ id: string; travel_reason: string }>(
        'select id, travel_reason from reservation where id = any($1)',
        [[lazer, outro]],
      );
      const r = Object.fromEntries(res.rows.map((x) => [x.id, x.travel_reason]));
      expect(r).toEqual({ [lazer]: 'LAZER_FERIAS', [outro]: 'OUTRO' });
    });
  });

  it('reserva criada por SQL depois da migração não tem principal; o backfill cria um, sem duplicar', async () => {
    const t = await createTenantAsOwner(owner, { slug: `f5b-bf-${randomUUID().slice(0, 8)}` });
    tenants.push(t.id);
    const guestId = await insertGuest(owner, t.id);
    const bare = await insertReservation(owner, t.id, guestId);
    const withRow = await hotel(); // já tem a linha do principal

    const count = async (reservationId: string) =>
      (
        await owner.query<{ n: number; primaries: number }>(
          `select count(*)::int as n, count(*) filter (where is_primary)::int as primaries
             from reservation_guest where reservation_id = $1`,
          [reservationId],
        )
      ).rows[0]!;

    expect(await count(bare)).toEqual({ n: 0, primaries: 0 });
    await ownerRolledBack(async () => {
      await owner.query(block('guest-backfill'));
      expect(await count(bare)).toEqual({ n: 1, primaries: 1 });
      expect(await count(withRow.reservationId)).toEqual({ n: 1, primaries: 1 });
      const row = await owner.query<{ guest_id: string; position: number }>(
        'select guest_id, position from reservation_guest where reservation_id = $1',
        [bare],
      );
      expect(row.rows[0]).toEqual({ guest_id: guestId, position: 0 });
    });
  });

  it('apagar o pré-check-in solta o documento sem anular tenant_id', async () => {
    const a = await hotel();
    const preId = randomUUID();
    await owner.query(
      `insert into pre_checkin (id, tenant_id, reservation_id, token_hash, expires_at)
       values ($1, $2, $3, $4, now() + interval '7 days')`,
      [preId, a.tenantId, a.reservationId, createHash('sha256').update(preId).digest('hex')],
    );
    const docId = randomUUID();
    await owner.query(
      `insert into guest_document (id, tenant_id, reservation_id, pre_checkin_id, slot, kind, mime, size_bytes, consent_version)
       values ($1, $2, $3, $4, 1, 'FRONT', 'image/jpeg', 10, 'v1')`,
      [docId, a.tenantId, a.reservationId, preId],
    );
    await owner.query('delete from pre_checkin where id = $1', [preId]);
    const { rows } = await owner.query(
      'select tenant_id, pre_checkin_id from guest_document where id = $1',
      [docId],
    );
    expect(rows[0]).toEqual({ tenant_id: a.tenantId, pre_checkin_id: null });
  });

  it('as colunas novas de guest, reservation, pre_checkin, tenant e tenant_settings existem com os defaults', async () => {
    const { rows } = await owner.query<{
      table_name: string;
      column_name: string;
      is_nullable: string;
      column_default: string | null;
    }>(
      `select table_name, column_name, is_nullable, column_default from information_schema.columns
        where table_schema = 'public' and (
              (table_name = 'guest' and column_name in ('cpf_lookup','passport_lookup','phone_lookup',
                 'whatsapp_opt_in_at','whatsapp_opt_in_version','whatsapp_opt_in_source','whatsapp_opt_out_at'))
           or (table_name = 'reservation' and column_name in ('fnrh_reserva_id','checked_in_at','checked_out_at'))
           or (table_name = 'pre_checkin' and column_name in ('documents_consent_version',
                 'sensitive_consent_version','whatsapp_opt_in','issued_at'))
           or (table_name = 'tenant' and column_name in ('cnpj','cadastur'))
           or (table_name = 'tenant_settings' and column_name in ('reminder_enabled','reminder_days_before',
                 'arrival_instructions','review_enabled','review_url','precheckin_documents',
                 'document_retention_days','auto_anonymize_years')))`,
    );
    expect(rows).toHaveLength(24);
    const col = (t: string, c: string) =>
      rows.find((r) => r.table_name === t && r.column_name === c)!;
    expect(col('pre_checkin', 'issued_at').is_nullable).toBe('NO');
    expect(col('tenant_settings', 'reminder_days_before').column_default).toBe('2');
    expect(col('tenant_settings', 'document_retention_days').column_default).toBe('90');
    expect(col('tenant_settings', 'reminder_enabled').column_default).toBe('true');
    expect(col('tenant_settings', 'review_enabled').column_default).toBe('false');
    expect(col('tenant_settings', 'precheckin_documents').column_default).toContain('OPTIONAL');
    const required = rows.filter((r) => r.is_nullable === 'NO').map((r) => r.column_name);
    expect(required.sort()).toEqual(
      [
        'document_retention_days',
        'issued_at',
        'precheckin_documents',
        'reminder_days_before',
        'reminder_enabled',
        'review_enabled',
      ].sort(),
    );
  });
});

/**
 * Em produção (Railway) o dono das tabelas não é superuser: a migração tem de funcionar com FORCE
 * RLS valendo para ele. Banco e papel descartáveis, criados pelo superuser dos testes.
 */
describe('Fase 5B: migração aplicada por um dono sem superuser', () => {
  const suffix = randomUUID().replaceAll('-', '').slice(0, 12);
  const role = `phzm_mig_${suffix}`;
  const database = `phzm_mig_${suffix}`;
  const password = `pw_${suffix}`;
  let admin: pg.Client;

  function urlFor(user: string | null): string {
    const u = new URL(ownerUrl());
    if (user) {
      u.username = user;
      u.password = password;
    }
    u.pathname = `/${database}`;
    return u.toString();
  }

  beforeAll(async () => {
    admin = new pg.Client({ connectionString: ownerUrl() });
    await admin.connect();
    await admin.query(
      `create role ${role} login nosuperuser nocreatedb nocreaterole password '${password}'`,
    );
    await admin.query(`create database ${database} owner ${role}`);
  });

  afterAll(async () => {
    await admin.query(`drop database if exists ${database} with (force)`);
    await admin.query(`drop role if exists ${role}`);
    await admin.end();
  });

  it('cria o principal, troca os códigos, preenche país e issued_at e as funções veem as mensagens', async () => {
    const wamid = `wamid.${randomUUID()}`;
    const toLookup = `hash-${randomUUID()}`;
    let inbound: { tenant_id: string; guest_id: string } | undefined;
    const folders = readdirSync(MIGRATIONS_DIR)
      .filter((d) => /^\d+_/.test(d))
      .sort();
    const before = folders.filter((d) => !d.endsWith(FASE5B_SUFFIX));
    expect(before.length).toBe(folders.length - 1);

    const mig = new pg.Client({ connectionString: urlFor(role) });
    await mig.connect();
    try {
      const sup = await mig.query<{ rolsuper: boolean }>(
        'select rolsuper from pg_roles where rolname = current_user',
      );
      expect(sup.rows[0]!.rolsuper).toBe(false);

      for (const folder of before) {
        await mig.query(readFileSync(path.join(MIGRATIONS_DIR, folder, 'migration.sql'), 'utf8'));
      }

      // Dados da 5A, gravados como o dono (que também passa pela RLS: precisa do contexto).
      const tenantId = randomUUID();
      const guestId = randomUUID();
      const reservationId = randomUUID();
      await mig.query('begin');
      await mig.query(`select set_config('app.tenant_id', $1, true)`, [tenantId]);
      await mig.query(
        `insert into organization (id, name, slug, created_at) values ($1, 'Hotel', $2, now())`,
        [tenantId, `mig-${suffix}`],
      );
      await mig.query(
        `insert into tenant (id, slug, name, trial_ends_at) values ($1, $2, 'Hotel', now() + interval '30 days')`,
        [tenantId, `mig-${suffix}`],
      );
      await mig.query(
        `insert into guest (id, tenant_id, name, gender, nationality_type)
         values ($1, $2, 'Ana', 'FEMININO', 'BRASILEIRO')`,
        [guestId, tenantId],
      );
      await mig.query(
        `insert into reservation (id, tenant_id, code, guest_id, channel, status, total, policy_snapshot, travel_reason)
         values ($1, $2, 'MIG001', $3, 'DESK', 'CONFIRMED', 10000, '{}', 'EVENTO')`,
        [reservationId, tenantId, guestId],
      );
      await mig.query(
        `insert into pre_checkin (id, tenant_id, reservation_id, token_hash, expires_at, created_at)
         values (gen_random_uuid(), $1, $2, $3, now() + interval '7 days', '2026-11-01T12:00:00Z')`,
        [tenantId, reservationId, `h-${suffix}`],
      );
      await mig.query('commit');

      await mig.query(fase5bSql());

      // Mensagens de WhatsApp ao mesmo número em dois hotéis, gravadas como o dono no contexto de
      // cada hotel. As funções SECURITY DEFINER depois rodam como esse dono, sem contexto: só as
      // policies owner_message_* deixam elas verem e cancelarem essas linhas.
      const otherTenantId = randomUUID();
      const otherGuestId = randomUUID();
      await mig.query('begin');
      await mig.query(`select set_config('app.tenant_id', $1, true)`, [otherTenantId]);
      await mig.query(
        `insert into organization (id, name, slug, created_at) values ($1, 'Outro', $2, now())`,
        [otherTenantId, `mig2-${suffix}`],
      );
      await mig.query(
        `insert into tenant (id, slug, name, trial_ends_at) values ($1, $2, 'Outro', now() + interval '30 days')`,
        [otherTenantId, `mig2-${suffix}`],
      );
      await mig.query(`insert into guest (id, tenant_id, name) values ($1, $2, 'Bia')`, [
        otherGuestId,
        otherTenantId,
      ]);
      await mig.query('commit');

      const insertMessage = async (
        tid: string,
        gid: string,
        providerId: string | null,
        createdAt: string,
      ) => {
        await mig.query('begin');
        await mig.query(`select set_config('app.tenant_id', $1, true)`, [tid]);
        await mig.query(
          `insert into message_log (id, tenant_id, guest_id, channel, template, status, idempotency_key,
                                    to_lookup, provider_message_id, created_at)
           values (gen_random_uuid(), $1, $2, 'WHATSAPP', 't', 'QUEUED', $3, $4, $5, $6)`,
          [tid, gid, `k-${randomUUID()}`, toLookup, providerId, createdAt],
        );
        await mig.query('commit');
      };
      await insertMessage(tenantId, guestId, wamid, '2026-12-01T12:00:00Z');
      await insertMessage(otherTenantId, otherGuestId, null, '2026-12-02T12:00:00Z');
      inbound = { tenant_id: otherTenantId, guest_id: otherGuestId };
    } finally {
      await mig.end();
    }

    // O papel da aplicação, no banco descartável e sem contexto de hotel, só pelas funções.
    const appUrlForDb = new URL(appUrl());
    appUrlForDb.pathname = `/${database}`;
    const web = new pg.Client({ connectionString: appUrlForDb.toString() });
    await web.connect();
    try {
      const direct = await web.query('select 1 from message_log');
      expect(direct.rowCount).toBe(0);
      const lookup = await web.query('select * from public.message_log_lookup($1)', [wamid]);
      expect(lookup.rows).toHaveLength(1);
      const inb = await web.query('select * from public.whatsapp_inbound_lookup($1)', [toLookup]);
      expect(inb.rows).toEqual([inbound]);
      await web.query('select public.whatsapp_suppress($1)', [toLookup]);
      const sup = await web.query('select public.whatsapp_is_suppressed($1) as s', [toLookup]);
      expect(sup.rows[0].s).toBe(true);
    } finally {
      await web.end();
    }

    const check = new pg.Client({ connectionString: urlFor(null) });
    await check.connect();
    try {
      const rg = await check.query('select guest_id, is_primary, position from reservation_guest');
      expect(rg.rows).toHaveLength(1);
      expect(rg.rows[0]).toMatchObject({ is_primary: true, position: 0 });
      const g = await check.query('select gender, nationality_country from guest');
      expect(g.rows[0]).toEqual({ gender: 'MULHER', nationality_country: 'BR' });
      const r = await check.query('select travel_reason from reservation');
      expect(r.rows[0].travel_reason).toBe('CONGRESSO_FEIRA');
      const p = await check.query('select issued_at = created_at as same from pre_checkin');
      expect(p.rows[0].same).toBe(true);
      const force = await check.query<{ relname: string; relforcerowsecurity: boolean }>(
        `select relname, relforcerowsecurity from pg_class
          where relname in ('guest','reservation','pre_checkin') order by relname`,
      );
      expect(force.rows.every((x) => x.relforcerowsecurity)).toBe(true);
      const statuses = await check.query<{ status: string }>(
        'select status from message_log where to_lookup = $1',
        [toLookup],
      );
      expect(statuses.rows.map((x) => x.status)).toEqual(['CANCELLED', 'CANCELLED']);
    } finally {
      await check.end();
    }
  });
});
