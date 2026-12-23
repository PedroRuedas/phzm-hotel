import type { Metadata } from 'next';
import { headers } from 'next/headers';
import { forbidden } from 'next/navigation';

import { redirectIfTermsPending } from '@/app/(app)/[tenantSlug]/_lib/terms-gate';
import { housekeepingBoard } from '@/modules/housekeeping/status';
import { can } from '@/server/auth/permissions';
import { getTenantContext, hotelDisplayName } from '@/server/tenant-context';

import { RoomStatusList } from './room-status-list';

export async function generateMetadata({
  params,
}: PageProps<'/[tenantSlug]/governanca'>): Promise<Metadata> {
  const { tenantSlug } = await params;
  const ctx = await getTenantContext(tenantSlug);
  return { title: `Governança · ${hotelDisplayName(ctx)}` };
}

export default async function GovernancaPage({ params }: PageProps<'/[tenantSlug]/governanca'>) {
  const { tenantSlug } = await params;
  const ctx = await getTenantContext(tenantSlug);
  await redirectIfTermsPending(ctx);
  if (!can(ctx.role, 'housekeeping.update')) forbidden();

  const board = await housekeepingBoard(await headers(), tenantSlug, new Date());
  const total = Object.values(board.groups).reduce((sum, rooms) => sum + rooms.length, 0);

  return (
    <div className="flex flex-col gap-8">
      <header className="flex flex-col gap-1.5">
        <h1 className="text-4xl font-semibold tracking-tight sm:text-5xl">Governança</h1>
        <p className="text-base text-muted-foreground">
          Toque no botão de cada quarto para avançar a limpeza. A tela se atualiza sozinha.
        </p>
      </header>
      {total === 0 ? (
        <p className="rounded-2xl border border-dashed border-input/60 px-5 py-8 text-muted-foreground">
          Ainda não há quartos ativos neste hotel.
        </p>
      ) : (
        <RoomStatusList
          tenantSlug={tenantSlug}
          groups={board.groups}
          canBlockOnMap={can(ctx.role, 'reservations.write')}
        />
      )}
    </div>
  );
}
