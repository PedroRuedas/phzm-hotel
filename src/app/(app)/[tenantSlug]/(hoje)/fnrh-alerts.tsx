import { Landmark } from 'lucide-react';
import { headers } from 'next/headers';
import Link from 'next/link';

import { fnrhAlerts } from '@/modules/fnrh/view';
import { can, type Role } from '@/server/auth/permissions';

const LINK =
  'inline-flex min-h-11 items-center rounded-md underline-offset-4 hover:underline focus-visible:outline-2 focus-visible:outline-ring';

function plural(count: number, one: string, many: string): string {
  return `${count} ${count === 1 ? one : many}`;
}

/**
 * "Fichas do governo" da tela Hoje (spec 5B §5.3.4): quantos envios à FNRH estão parados e com
 * erro, a lista das reservas (link para a ficha de cada uma) e o aviso da chave recusada.
 * Exige `reservations.write` (quem chama confere). Sem nada a avisar, não ocupa espaço.
 */
export async function FnrhAlerts({ tenantSlug, role }: { tenantSlug: string; role: Role }) {
  const alerts = await fnrhAlerts(await headers(), tenantSlug);
  if (alerts.blocked === 0 && alerts.failed === 0 && !alerts.needsReconnect) return null;
  const counts = [
    alerts.blocked > 0 ? plural(alerts.blocked, 'envio parado', 'envios parados') : null,
    alerts.failed > 0 ? plural(alerts.failed, 'envio com erro', 'envios com erro') : null,
  ].filter(Boolean);

  return (
    <section
      aria-labelledby="fnrh-alertas-titulo"
      data-field="fnrh-alerts"
      className="flex flex-col gap-3 rounded-2xl border border-border bg-card p-5 text-card-foreground"
    >
      <h2
        id="fnrh-alertas-titulo"
        className="flex items-center gap-2 font-heading text-lg font-semibold"
      >
        <Landmark aria-hidden="true" className="size-5" />
        Fichas do governo
      </h2>
      {alerts.needsReconnect ? (
        <p className="text-sm" data-field="fnrh-alerts-reconnect">
          O governo recusou a chave da FNRH: as fichas estão paradas até conectar de novo.{' '}
          {can(role, 'settings.manage') ? (
            <Link className={`${LINK} text-primary`} href={`/${tenantSlug}/configuracoes/fnrh`}>
              Conectar de novo
            </Link>
          ) : (
            'Peça ao dono ou ao gerente.'
          )}
        </p>
      ) : null}
      {counts.length > 0 ? (
        <p className="text-sm text-muted-foreground" data-field="fnrh-alerts-counts">
          {counts.join(' e ')}. Abra a reserva para ver o que falta.
        </p>
      ) : null}
      {alerts.reservations.length > 0 ? (
        <ul className="flex flex-col">
          {alerts.reservations.map((r) => (
            <li key={r.code} className="text-sm">
              <Link className={LINK} href={`/${tenantSlug}/reservas/${r.code}`}>
                Reserva {r.code} · {r.guestName}
              </Link>
            </li>
          ))}
        </ul>
      ) : null}
    </section>
  );
}
