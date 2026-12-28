/**
 * Importação dos pré-check-ins feitos pelo hóspede no gov.br (spec Fase 5B §5.3.6), chamada pelo
 * job `fnrh.import-precheckins`.
 *
 * - Por hotel conectado: `listPrecheckins` (sem vínculo, de hoje a hoje + 7 dias no fuso do hotel)
 *   e, para cada um, casa por `cpfLookup`/`passportLookup` com os hóspedes (`reservationGuests`)
 *   das reservas `CONFIRMED` com chegada na janela.
 * - Casou com um só hóspede: `writeFicha` com `onlyEmpty` (nunca sobrescreve o que a recepção ou
 *   o pré-check-in do Phzm gravaram) e audit `guest.fnrh_precheckin_imported` `{ guestId, fields }`.
 *   Mais de um: "ambíguo", nada gravado. Nenhum: "sem reserva", nada gravado.
 * - O parse descarta raça e deficiência (o hotel não tem consentimento para guardá-las) e o
 *   `hospede_id` do governo não é guardado: no check-in esse hóspede vai no `REGISTER` como os
 *   outros.
 * - Os contadores da passada vão para `fnrh_connection.last_import_*` (Configurações → FNRH).
 *
 * HTTP fora de transação: lê a conexão, chama o governo, grava em transações novas. Nada de CPF,
 * nome ou payload em log ou audit: só ids, nomes de campo e códigos curtos.
 */
import { ZodError } from 'zod';

import { addDays, fromDbDate, todayIn, toDbDate, type LocalDate } from '@/lib/dates';
import { normalizeBrPhone } from '@/lib/phone';
import { recordAudit } from '@/modules/audit/audit';
import { GuestAnonymizedError, passportLookupValue, writeFicha } from '@/modules/guests/ficha';
import { birthAfterCheckIn, fichaSchemaFor, type FichaData } from '@/modules/guests/ficha-rules';
import type { FnrhDomains } from '@/modules/guests/fnrh-domains';
import { reservationGuests } from '@/modules/guests/reservation-guests';
import { normalizeCpf } from '@/modules/payments/cpf';
import { lockReservation } from '@/modules/reservations/shared';
import { NotFoundError } from '@/server/auth/errors';
import { withTenant } from '@/server/db/tenant';
import { lookupHash } from '@/server/security/secrets';

import { getFnrhAccess, markFnrhNeedsReconnect } from './access';
import { FnrhError, type FnrhClient, type FnrhPrecheckin } from './api/client';

/** Dias à frente da janela de chegada (hoje + 7). */
export const FNRH_IMPORT_WINDOW_DAYS = 7;

export type FnrhImportCounts = { imported: number; unmatched: number; ambiguous: number };

function clean(value: string | null | undefined): string | null {
  const v = value?.trim();
  return v ? v : null;
}

function upper(value: string | null | undefined): string | null {
  return clean(value)?.toUpperCase() ?? null;
}

/**
 * Pré-check-in do governo → campos da ficha (pura). Só pessoa e contato; raça, deficiência e o
 * `hospede_id` ficam de fora. Campo vazio não entra. Ainda sem validação: o formato de cada campo
 * é conferido no `importFichaParse`, com os domínios em vigor.
 */
export function precheckinToFicha(p: FnrhPrecheckin): Partial<FichaData> {
  const out: Partial<Record<keyof FichaData, string>> = {};
  const set = (key: keyof FichaData, value: string | null) => {
    if (value) out[key] = value;
  };
  set('name', clean(p.nome));
  set('socialName', clean(p.nomeSocial));
  set('nationalityCountry', upper(p.nacionalidade));
  set('gender', upper(p.genero));
  set('birthDate', clean(p.dataNascimento)?.slice(0, 10) ?? null);
  const docType = upper(p.documento?.tipo);
  const docNumber = clean(p.documento?.numero);
  if (docNumber && docType === 'CPF') set('cpf', normalizeCpf(docNumber));
  if (docNumber && docType === 'PASSAPORTE') {
    set('documentType', 'PASSAPORTE');
    set('documentNumber', passportLookupValue(docNumber));
  }
  const c = p.contato;
  set('email', clean(c.email));
  const phone = clean(c.telefone);
  set('phone', phone ? normalizeBrPhone(phone) : null);
  set('zipCode', clean(c.cep)?.replace(/\D/g, '') ?? null);
  set('street', clean(c.logradouro));
  set('number', clean(c.numero));
  set('complement', clean(c.complemento));
  set('district', clean(c.bairro));
  set('residenceCountry', upper(c.paisResidencia));
  set('cityCode', c.cidadeId === null ? null : String(c.cidadeId));
  set('state', upper(c.uf));
  return out as Partial<FichaData>;
}

/**
 * O `parse` do `writeFicha` para a importação: valida campo a campo com o schema da ficha nos
 * domínios em vigor. Campo inválido (código que o governo criou e ainda não está no cache,
 * telefone fora do formato) fica vazio sem derrubar os outros; nascimento depois da chegada
 * também. Com `onlyEmpty`, vazio nunca apaga nada.
 */
export function importFichaParse(
  partial: Partial<FichaData>,
): (checkIn: LocalDate, domains: FnrhDomains) => FichaData {
  return (checkIn, domains) => {
    const shape = fichaSchemaFor(domains).shape;
    const out: Record<string, unknown> = {};
    for (const [key, schema] of Object.entries(shape)) {
      const parsed = schema.safeParse(partial[key as keyof FichaData] ?? null);
      out[key] = parsed.success ? parsed.data : null;
    }
    if (birthAfterCheckIn(out.birthDate as string | null, checkIn)) out.birthDate = null;
    // Nome é obrigatório no schema; vazio aqui nunca é gravado (o hóspede já tem nome).
    if (typeof out.name !== 'string') out.name = '';
    return out as FichaData;
  };
}

interface Candidate {
  reservationId: string;
  checkIn: LocalDate;
  guestId: string;
  cpfLookup: string | null;
  passportLookup: string | null;
}

/** Hóspedes das reservas `CONFIRMED` com a primeira chegada em `[from, to]`. */
async function loadCandidates(
  tenantId: string,
  from: LocalDate,
  to: LocalDate,
): Promise<Candidate[]> {
  return withTenant(tenantId, async (tx) => {
    const reservations = await tx.reservation.findMany({
      where: {
        tenantId,
        status: 'CONFIRMED',
        stays: { some: { checkIn: { gte: toDbDate(from), lte: toDbDate(to) } } },
      },
      select: {
        id: true,
        stays: { orderBy: { checkIn: 'asc' }, take: 1, select: { checkIn: true } },
      },
      orderBy: { id: 'asc' },
    });
    const links: { reservationId: string; checkIn: LocalDate; guestId: string }[] = [];
    for (const r of reservations) {
      const first = r.stays[0];
      if (!first) continue;
      const checkIn = fromDbDate(first.checkIn);
      if (checkIn < from || checkIn > to) continue;
      for (const row of await reservationGuests(tx, tenantId, r.id)) {
        links.push({ reservationId: r.id, checkIn, guestId: row.guestId });
      }
    }
    if (links.length === 0) return [];
    const guests = await tx.guest.findMany({
      where: {
        tenantId,
        id: { in: [...new Set(links.map((l) => l.guestId))] },
        anonymizedAt: null,
        OR: [{ cpfLookup: { not: null } }, { passportLookup: { not: null } }],
      },
      select: { id: true, cpfLookup: true, passportLookup: true },
    });
    const byId = new Map(guests.map((g) => [g.id, g]));
    return links.flatMap((l) => {
      const g = byId.get(l.guestId);
      return g ? [{ ...l, cpfLookup: g.cpfLookup, passportLookup: g.passportLookup }] : [];
    });
  });
}

/** Os hashes de busca do documento do pré-check-in (a mesma forma que a ficha grava). */
function lookupsOf(p: FnrhPrecheckin): { cpf: string | null; passport: string | null } {
  const type = upper(p.documento?.tipo);
  const number = clean(p.documento?.numero);
  if (!number) return { cpf: null, passport: null };
  if (type === 'CPF') {
    const digits = normalizeCpf(number);
    return { cpf: digits.length === 11 ? lookupHash(digits) : null, passport: null };
  }
  if (type === 'PASSAPORTE')
    return { cpf: null, passport: lookupHash(passportLookupValue(number)) };
  return { cpf: null, passport: null };
}

/**
 * Grava o pré-check-in no hóspede que casou, com a reserva travada (a mesma trava da ficha e da
 * LGPD). Devolve false quando o caso mudou desde a leitura (reserva não está mais confirmada,
 * hóspede anonimizado ou fora da reserva): conta como sem reserva.
 */
async function importInto(
  tenantId: string,
  match: Candidate,
  p: FnrhPrecheckin,
  now: Date,
): Promise<boolean> {
  try {
    return await withTenant(tenantId, async (tx) => {
      const { status } = await lockReservation(tx, tenantId, match.reservationId);
      if (status !== 'CONFIRMED') return false;
      const { fields } = await writeFicha(
        tx,
        tenantId,
        match.reservationId,
        match.guestId,
        importFichaParse(precheckinToFicha(p)),
        { onlyEmpty: true, now },
      );
      if (fields.length > 0) {
        await recordAudit(tx, {
          actorUserId: null,
          action: 'guest.fnrh_precheckin_imported',
          entity: 'guest',
          entityId: match.guestId,
          metadata: { guestId: match.guestId, fields },
        });
      }
      return true;
    });
  } catch (err) {
    if (
      err instanceof GuestAnonymizedError ||
      err instanceof NotFoundError ||
      err instanceof ZodError
    ) {
      return false;
    }
    throw err;
  }
}

/**
 * Uma passada da importação num hotel. Sem acesso à FNRH (sem conexão, `NEEDS_RECONNECT`):
 * `null`, nada chamado nem gravado. Governo recusa a credencial: a conexão passa a
 * `NEEDS_RECONNECT` e o `FnrhError` sobe (o job registra o código); os contadores ficam.
 */
export async function importTenantPrecheckins(
  tenantId: string,
  client: FnrhClient,
  now: Date,
): Promise<FnrhImportCounts | null> {
  const access = await getFnrhAccess(tenantId);
  if (!access) return null;
  const timezone = await withTenant(tenantId, async (tx) => {
    const tenant = await tx.tenant.findUniqueOrThrow({
      where: { id: tenantId },
      select: { timezone: true },
    });
    return tenant.timezone;
  });
  const from = todayIn(timezone, now);
  const to = addDays(from, FNRH_IMPORT_WINDOW_DAYS);
  let precheckins: FnrhPrecheckin[];
  try {
    precheckins = await client.listPrecheckins(access.cred, { from, to, linked: false });
  } catch (err) {
    if (err instanceof FnrhError && err.code === 'UNAUTHORIZED') {
      await markFnrhNeedsReconnect(tenantId, 'FNRH_UNAUTHORIZED', access.cred);
    }
    throw err;
  }

  const counts: FnrhImportCounts = { imported: 0, unmatched: 0, ambiguous: 0 };
  const candidates = precheckins.length > 0 ? await loadCandidates(tenantId, from, to) : [];
  for (const p of precheckins) {
    const { cpf, passport } = lookupsOf(p);
    const matches = candidates
      .filter(
        (c) =>
          (cpf !== null && c.cpfLookup === cpf) ||
          (passport !== null && c.passportLookup === passport),
      )
      .sort((a, b) => a.checkIn.localeCompare(b.checkIn));
    const guests = new Set(matches.map((m) => m.guestId));
    if (guests.size > 1) {
      counts.ambiguous += 1;
      continue;
    }
    const match = matches[0];
    if (!match || !(await importInto(tenantId, match, p, now))) {
      counts.unmatched += 1;
      continue;
    }
    counts.imported += 1;
  }

  await withTenant(tenantId, (tx) =>
    tx.fnrhConnection.updateMany({
      where: { tenantId },
      data: {
        lastImportAt: now,
        lastImportImported: counts.imported,
        lastImportUnmatched: counts.unmatched,
        lastImportAmbiguous: counts.ambiguous,
      },
    }),
  );
  return counts;
}
