import { MessageCircleWarning } from 'lucide-react';
import { headers } from 'next/headers';
import Link from 'next/link';

import { failedMessagesSince } from '@/modules/messages/view';

const LINK =
  'inline-flex min-h-11 items-center rounded-md underline-offset-4 hover:underline focus-visible:outline-2 focus-visible:outline-ring';

/** "13/12 às 14:05", no fuso do hotel. */
function when(at: Date, timezone: string): string {
  const date = new Intl.DateTimeFormat('pt-BR', {
    day: '2-digit',
    month: '2-digit',
    timeZone: timezone,
  }).format(at);
  const time = new Intl.DateTimeFormat('pt-BR', {
    hour: '2-digit',
    minute: '2-digit',
    timeZone: timezone,
  }).format(at);
  return `${date} às ${time}`;
}

/**
 * "Mensagens não entregues" da tela Hoje (spec 5B §5.5.8): os avisos `FAILED` dos últimos 7
 * dias, cada um com o link da reserva. Exige `reservations.write` (quem chama confere). Sem
 * nada a avisar, não ocupa espaço.
 */
export async function MessageAlerts({
  tenantSlug,
  timezone,
}: {
  tenantSlug: string;
  timezone: string;
}) {
  const failed = await failedMessagesSince(await headers(), tenantSlug, new Date());
  if (failed.length === 0) return null;

  return (
    <section
      aria-labelledby="mensagens-falhas-titulo"
      className="flex flex-col gap-3 rounded-2xl border border-border bg-card p-5 text-card-foreground"
    >
      <h2
        id="mensagens-falhas-titulo"
        className="flex items-center gap-2 font-heading text-lg font-semibold"
      >
        <MessageCircleWarning aria-hidden="true" className="size-5" />
        Mensagens não entregues ({failed.length})
      </h2>
      <p className="text-sm text-muted-foreground">
        Avisos dos últimos 7 dias que não chegaram ao hóspede. Confira o contato na reserva.
      </p>
      <ul className="flex flex-col">
        {failed.map((m, i) => (
          <li key={`${m.reservationCode}-${i}`} className="text-sm">
            <Link className={LINK} href={`/${tenantSlug}/reservas/${m.reservationCode}`}>
              {m.label} · reserva {m.reservationCode} · {when(m.at, timezone)}
            </Link>
          </li>
        ))}
      </ul>
    </section>
  );
}
