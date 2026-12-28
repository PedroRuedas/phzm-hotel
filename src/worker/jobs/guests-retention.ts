import { todayIn } from '@/lib/dates';
import { passportLookupValue } from '@/modules/guests/ficha';
import { phoneLookupOf } from '@/modules/messages/consent';
import { getPrivacySettings } from '@/modules/settings/settings';
import { ownerQuery, type OwnerQuery } from '@/server/db/owner';
import { withTenant } from '@/server/db/tenant';
import { lookupHash, openSecret } from '@/server/security/secrets';

import type { JobDeps } from '../boss';

/** Hóspedes por transação no preenchimento dos hashes de busca. */
const LOOKUP_BATCH = 200;

export type GuestsRetentionResult = { documentsExpired: number; lookupsFilled: number };

/** Selo ilegível (chave trocada) vira null: o hóspede fica sem hash, sem derrubar o job. */
function openOrNull(sealed: string | null): string | null {
  if (!sealed) return null;
  try {
    return openSecret(sealed);
  } catch {
    return null;
  }
}

/**
 * Marca `RETENTION` os documentos das reservas encerradas (`CHECKED_OUT`, `CANCELLED`,
 * `NO_SHOW`, `EXPIRED`) cuja última saída mais `documentRetentionDays` já passou no fuso do
 * hotel (0 = no dia seguinte à saída). O `documents.purge` apaga os arquivos depois.
 */
async function expireDocuments(tenantId: string, now: Date): Promise<number> {
  return withTenant(tenantId, async (tx) => {
    const tenant = await tx.tenant.findUniqueOrThrow({
      where: { id: tenantId },
      select: { timezone: true },
    });
    const { documentRetentionDays } = await getPrivacySettings(tx, tenantId);
    const today = todayIn(tenant.timezone, now);
    return tx.$executeRaw`
      update guest_document d
         set deleted_at = ${now}, delete_reason = 'RETENTION'::document_delete_reason
       where d.tenant_id = ${tenantId}::uuid
         and d.deleted_at is null
         and d.reservation_id in (
           select r.id from reservation r
             join stay s on s.tenant_id = r.tenant_id and s.reservation_id = r.id
            where r.tenant_id = ${tenantId}::uuid
              and r.status::text in ('CHECKED_OUT', 'CANCELLED', 'NO_SHOW', 'EXPIRED')
            group by r.id
           having max(s.check_out) + ${documentRetentionDays}::int < ${today}::date)`;
  });
}

/**
 * Preenche os hashes de busca que faltam (`cpfLookup`, `passportLookup` de passaporte e
 * `phoneLookup`) dos hóspedes não anonimizados com o documento cifrado ou o telefone (dados de
 * antes dos hashes). Em lotes de 200, cada um numa transação. Devolve quantos hashes gravou.
 */
async function fillLookups(tenantId: string): Promise<number> {
  let filled = 0;
  let cursor: string | null = null;
  for (;;) {
    const after: string | null = cursor;
    const batch: { filled: number; size: number; last: string | null } = await withTenant(
      tenantId,
      async (tx) => {
        const guests = await tx.guest.findMany({
          where: {
            tenantId,
            anonymizedAt: null,
            ...(after ? { id: { gt: after } } : {}),
            OR: [
              { cpfLookup: null, cpfEnc: { not: null } },
              {
                passportLookup: null,
                documentType: 'PASSAPORTE',
                documentNumberEnc: { not: null },
              },
              { phoneLookup: null, phone: { not: null } },
            ],
          },
          orderBy: { id: 'asc' },
          take: LOOKUP_BATCH,
          select: {
            id: true,
            cpfEnc: true,
            cpfLookup: true,
            documentType: true,
            documentNumberEnc: true,
            passportLookup: true,
            phone: true,
            phoneLookup: true,
          },
        });
        let n = 0;
        for (const g of guests) {
          const data: { cpfLookup?: string; passportLookup?: string; phoneLookup?: string } = {};
          if (!g.cpfLookup) {
            const cpf = openOrNull(g.cpfEnc)?.replace(/\D/g, '');
            if (cpf) data.cpfLookup = lookupHash(cpf);
          }
          if (!g.passportLookup && g.documentType === 'PASSAPORTE') {
            const number = openOrNull(g.documentNumberEnc);
            if (number) data.passportLookup = lookupHash(passportLookupValue(number));
          }
          if (!g.phoneLookup) {
            const phone = phoneLookupOf(g.phone);
            if (phone) data.phoneLookup = phone;
          }
          const count = Object.keys(data).length;
          if (count === 0) continue;
          await tx.guest.updateMany({ where: { tenantId, id: g.id }, data });
          n += count;
        }
        return { filled: n, size: guests.length, last: guests.at(-1)?.id ?? null };
      },
    );
    filled += batch.filled;
    if (batch.size < LOOKUP_BATCH || !batch.last) break;
    cursor = batch.last;
  }
  return filled;
}

/**
 * `guests.retention` (diário, 04:30, §5.1.6 e §5.6): o prazo das fotos de documento e os
 * hashes de busca que faltam. A conexão owner só descobre os hotéis; o trabalho roda em
 * `withTenant`. Erro num hotel vai para o log (só o código) e não para os outros.
 */
export async function runGuestsRetention(
  deps: JobDeps,
  ownerDb: OwnerQuery = ownerQuery(),
): Promise<GuestsRetentionResult> {
  const now = deps.now();
  const result: GuestsRetentionResult = { documentsExpired: 0, lookupsFilled: 0 };
  const { rows } = await ownerDb.query<{ id: string }>('select id from tenant order by id');
  for (const { id: tenantId } of rows) {
    try {
      result.documentsExpired += await expireDocuments(tenantId, now);
      result.lookupsFilled += await fillLookups(tenantId);
    } catch {
      console.error(
        JSON.stringify({ event: 'guests.retention_failed', tenantId, code: 'UNEXPECTED' }),
      );
    }
  }
  return result;
}
