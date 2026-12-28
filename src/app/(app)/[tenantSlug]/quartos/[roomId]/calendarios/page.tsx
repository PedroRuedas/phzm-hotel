import { ArrowLeft, CalendarSync, RefreshCwOff, TriangleAlert } from 'lucide-react';
import type { Metadata } from 'next';
import { headers } from 'next/headers';
import Link from 'next/link';
import { forbidden, notFound } from 'next/navigation';

import { redirectIfTermsPending } from '@/app/(app)/[tenantSlug]/_lib/terms-gate';
import { todayIn } from '@/lib/dates';
import { isPanelLocked } from '@/modules/billing/gates';
import { getRoomCalendars, type RoomCalendarFeed } from '@/modules/ical/feeds';
import { CHANNEL_NAME, EXPORT_TARGET, icalErrorMessage } from '@/modules/ical/messages';
import { NotFoundError } from '@/server/auth/errors';
import { can } from '@/server/auth/permissions';
import { getTenantContext, hotelDisplayName } from '@/server/tenant-context';

import { AddFeedForm, ExportLink, RemoveFeedForm, SyncFeedForm } from './calendar-forms';

export async function generateMetadata({
  params,
}: PageProps<'/[tenantSlug]/quartos/[roomId]/calendarios'>): Promise<Metadata> {
  const { tenantSlug } = await params;
  const ctx = await getTenantContext(tenantSlug);
  return { title: `Calendários do quarto · ${hotelDisplayName(ctx)}` };
}

/** Até 5 minutos atrás conta como "agora há pouco". */
const RECENT_MS = 5 * 60_000;

/** "14:05" se foi hoje (no fuso do hotel); "13/12 às 14:05" se antes. */
function when(at: Date, timezone: string, now: Date): string {
  const time = new Intl.DateTimeFormat('pt-BR', {
    hour: '2-digit',
    minute: '2-digit',
    timeZone: timezone,
  }).format(at);
  if (todayIn(timezone, at) === todayIn(timezone, now)) return `hoje às ${time}`;
  const date = new Intl.DateTimeFormat('pt-BR', {
    day: '2-digit',
    month: '2-digit',
    timeZone: timezone,
  }).format(at);
  return `${date} às ${time}`;
}

interface FeedStatus {
  success: string;
  failure: string | null;
}

function feedStatus(feed: RoomCalendarFeed, timezone: string, now: Date): FeedStatus {
  const { lastSyncAt, lastSuccessAt, lastError } = feed;
  let success: string;
  if (!lastSuccessAt)
    success = lastSyncAt ? 'Nunca sincronizou com sucesso.' : 'Ainda não sincronizado.';
  else if (now.getTime() - lastSuccessAt.getTime() <= RECENT_MS)
    success = 'Sincronizado agora há pouco.';
  else success = `Sincronizado ${when(lastSuccessAt, timezone, now)}.`;
  // O erro só vale se a última tentativa foi depois do último sucesso.
  const failed =
    lastError && lastSyncAt && (!lastSuccessAt || lastSyncAt.getTime() > lastSuccessAt.getTime());
  return { success, failure: failed ? icalErrorMessage(lastError) : null };
}

export default async function RoomCalendarsPage({
  params,
}: PageProps<'/[tenantSlug]/quartos/[roomId]/calendarios'>) {
  const { tenantSlug, roomId } = await params;
  const ctx = await getTenantContext(tenantSlug);
  await redirectIfTermsPending(ctx);
  if (!can(ctx.role, 'reservations.write')) forbidden();
  let data;
  try {
    data = await getRoomCalendars(await headers(), tenantSlug, roomId);
  } catch (error) {
    if (error instanceof NotFoundError) notFound();
    throw error;
  }
  const { room, feeds, exports, canManage, encryptionReady } = data;
  const timezone = ctx.tenant.timezone;
  const now = new Date();

  return (
    <div className="flex flex-col gap-10">
      <header className="flex flex-col gap-1.5">
        {canManage ? (
          <Link
            href={`/${tenantSlug}/quartos`}
            className="inline-flex min-h-11 w-fit items-center gap-1.5 text-sm font-medium text-primary underline-offset-4 hover:underline"
          >
            <ArrowLeft aria-hidden="true" className="size-4" />
            Quartos
          </Link>
        ) : null}
        <h1 className="text-4xl font-semibold tracking-tight sm:text-5xl">
          Calendários do quarto {room.name}
        </h1>
        <p className="max-w-2xl text-base text-muted-foreground">
          Os bloqueios do Booking, do Airbnb e de outros canais entram aqui a cada 15 minutos. Uma
          reserva local nunca é mexida: se bater com um bloqueio de fora, aparece um aviso em Hoje.
        </p>
      </header>

      {!encryptionReady ? (
        <p
          role="alert"
          className="flex items-start gap-2.5 rounded-xl border border-border bg-card p-4 text-sm"
        >
          <TriangleAlert aria-hidden="true" className="mt-0.5 size-4 shrink-0" />
          Falta configurar a chave de cifra do servidor (PAYMENTS_ENCRYPTION_KEY). Sem ela não dá
          para guardar calendários nem gerar links de exportação.
        </p>
      ) : null}

      <section
        aria-labelledby="importar-titulo"
        className="flex flex-col gap-5 rounded-2xl border border-border bg-card p-5 sm:p-7"
      >
        <div className="flex flex-col gap-1">
          <h2 id="importar-titulo" className="text-2xl font-semibold tracking-tight">
            Importar de outros canais
          </h2>
          <p className="text-sm text-muted-foreground">
            Cada calendário vira bloqueio no mapa nas noites vendidas no canal.
          </p>
        </div>

        {feeds.length === 0 ? (
          <p className="flex items-center gap-2.5 text-sm text-muted-foreground">
            <CalendarSync aria-hidden="true" className="size-5 shrink-0" strokeWidth={1.75} />
            Nenhum calendário externo neste quarto.
          </p>
        ) : (
          <ul aria-label="Calendários importados" className="flex flex-col gap-3">
            {feeds.map((feed) => {
              const label = `calendário do ${CHANNEL_NAME[feed.channel]} (${feed.host})`;
              const status = feedStatus(feed, timezone, now);
              return (
                <li
                  key={feed.id}
                  aria-label={label}
                  className="flex flex-col gap-3 rounded-xl border border-border p-4"
                >
                  <div className="flex flex-wrap items-baseline gap-x-3 gap-y-1">
                    <span className="font-medium">{CHANNEL_NAME[feed.channel]}</span>
                    <span className="text-sm break-all text-muted-foreground">{feed.host}</span>
                    {feed.stale ? (
                      <span className="inline-flex items-center gap-1.5 rounded-full bg-secondary px-2.5 py-0.5 text-sm text-secondary-foreground">
                        <RefreshCwOff aria-hidden="true" className="size-3.5" />
                        Desatualizado
                      </span>
                    ) : null}
                  </div>
                  <p className="text-sm">{status.success}</p>
                  {status.failure ? (
                    <p className="flex items-start gap-2 text-sm text-destructive">
                      <TriangleAlert aria-hidden="true" className="mt-0.5 size-4 shrink-0" />
                      Última tentativa falhou: {status.failure}
                    </p>
                  ) : null}
                  {canManage ? (
                    <div className="flex flex-col gap-2 sm:flex-row">
                      <SyncFeedForm
                        tenantSlug={tenantSlug}
                        roomId={room.id}
                        feedId={feed.id}
                        label={label}
                      />
                      <RemoveFeedForm
                        tenantSlug={tenantSlug}
                        roomId={room.id}
                        feedId={feed.id}
                        label={label}
                      />
                    </div>
                  ) : null}
                </li>
              );
            })}
          </ul>
        )}

        {canManage && encryptionReady ? (
          <div className="flex flex-col gap-3 border-t border-border pt-5">
            <h3 className="font-sans text-base font-semibold">Adicionar calendário</h3>
            <AddFeedForm tenantSlug={tenantSlug} roomId={room.id} />
          </div>
        ) : null}
      </section>

      <section
        aria-labelledby="exportar-titulo"
        className="flex flex-col gap-5 rounded-2xl border border-border bg-card p-5 sm:p-7"
      >
        <div className="flex flex-col gap-1">
          <h2 id="exportar-titulo" className="text-2xl font-semibold tracking-tight">
            Enviar para os canais
          </h2>
          <p className="text-sm text-muted-foreground">
            Cole cada link no canal certo para ele fechar as noites já ocupadas aqui. O link de um
            canal não leva o que veio dele mesmo, e não mostra nome nem dado de hóspede.
          </p>
        </div>
        {exports.length === 0 ? (
          <p className="text-sm text-muted-foreground">
            {isPanelLocked(ctx.tenant.status)
              ? 'A assinatura está suspensa. Novos links de exportação só podem ser gerados após regularizar a assinatura.'
              : canManage
                ? 'Os links aparecem depois que a chave de cifra for configurada.'
                : 'O dono ou o gerente ainda não abriram esta tela; os links aparecem depois disso.'}
          </p>
        ) : (
          <div className="grid gap-3 lg:grid-cols-3">
            {exports.map((e) => (
              <ExportLink
                key={e.channel}
                tenantSlug={tenantSlug}
                roomId={room.id}
                channel={e.channel}
                target={EXPORT_TARGET[e.channel]}
                url={e.url}
                canManage={canManage}
              />
            ))}
          </div>
        )}
      </section>
    </div>
  );
}
