/**
 * "Possível não comparecimento" na tela "Hoje": reservas confirmadas cuja chegada era hoje,
 * sem check-in, depois do horário de corte do hotel. A regra é a mesma do botão da ficha
 * (`noShowBlocker`); aqui só se sugere, quem marca é a equipe.
 */
import { fromDbDate, todayIn, toDbDate } from '@/lib/dates';
import { getSettings } from '@/modules/settings/settings';
import { NotFoundError } from '@/server/auth/errors';
import { requireMembership } from '@/server/auth/session';
import { withTenant } from '@/server/db/tenant';

import { clockIn, noShowBlocker } from './lifecycle';

export interface NoShowSuggestion {
  reservationId: string;
  code: string;
  guestName: string;
}

/** Exige `reservations.write`. */
export async function getNoShowSuggestions(
  headers: Headers,
  slug: string,
  deps: { now?: () => Date } = {},
): Promise<NoShowSuggestion[]> {
  // Leitura: o painel suspenso fica só para consulta (D4).
  const { tenantId } = await requireMembership(headers, slug, 'reservations.write', {
    allowWhenSuspended: true,
  });
  const now = (deps.now ?? (() => new Date()))();
  return withTenant(tenantId, async (tx) => {
    const tenant = await tx.tenant.findFirst({
      where: { id: tenantId },
      select: { timezone: true },
    });
    if (!tenant) throw new NotFoundError();
    const { noShowCutoffTime } = await getSettings(tx, tenantId);
    const today = todayIn(tenant.timezone, now);
    const time = clockIn(tenant.timezone, now);
    const rows = await tx.reservation.findMany({
      where: { tenantId, status: 'CONFIRMED', stays: { some: { checkIn: toDbDate(today) } } },
      orderBy: { code: 'asc' },
      select: {
        id: true,
        code: true,
        status: true,
        guest: { select: { name: true } },
        stays: { select: { checkIn: true, checkOut: true } },
      },
    });
    return rows
      .filter((r) => {
        const ins = r.stays.map((s) => fromDbDate(s.checkIn)).sort();
        const outs = r.stays.map((s) => fromDbDate(s.checkOut)).sort();
        // Só a chegada de hoje: uma estadia que começou antes já é outra história.
        if (ins[0] !== today) return false;
        return (
          noShowBlocker({
            status: r.status,
            firstCheckIn: ins[0],
            lastCheckOut: outs.at(-1) ?? null,
            today,
            time,
            noShowCutoffTime,
            // O no-show não olha o saldo.
            balance: 0,
          }) === null
        );
      })
      .map((r) => ({ reservationId: r.id, code: r.code, guestName: r.guest.name }));
  });
}
