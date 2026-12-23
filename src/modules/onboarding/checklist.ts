/**
 * "Primeiros passos" do hotel novo (Fase 6A, D6): quatro itens obrigatórios e um opcional,
 * todos derivados dos dados reais do hotel. Só o Dono e o Gerente veem o cartão.
 */
import { getEnv } from '@/env';
import { can } from '@/server/auth/permissions';
import { requireMembership } from '@/server/auth/session';
import { withTenant } from '@/server/db/tenant';

export type OnboardingKey = 'contact' | 'rooms' | 'payments' | 'storefront' | 'calendars';

export interface OnboardingItem {
  key: OnboardingKey;
  done: boolean;
  optional: boolean;
  href: string;
}

export interface Onboarding {
  items: OnboardingItem[];
  requiredDone: number;
  requiredTotal: 4;
  visible: boolean;
  storefrontUrl: string;
}

export async function getOnboarding(headers: Headers, tenantSlug: string): Promise<Onboarding> {
  // Leitura de página: sem ação, vale também com o hotel suspenso.
  const { tenantId, role } = await requireMembership(headers, tenantSlug);

  const data = await withTenant(tenantId, async (tx) => {
    const [settings, subscription, mp, roomWithPrice, feeds, firstRoom] = await Promise.all([
      tx.tenantSettings.findUnique({
        where: { tenantId },
        select: {
          addressLine: true,
          whatsappContact: true,
          pixKey: true,
          pixKeyType: true,
          publicBookingEnabled: true,
        },
      }),
      tx.subscription.findUnique({ where: { tenantId }, select: { onboardingDismissedAt: true } }),
      tx.mpConnection.count({ where: { tenantId, status: 'CONNECTED' } }),
      // Tipo com preço base > 0 e ao menos um quarto ativo dele.
      tx.room.count({ where: { tenantId, active: true, roomType: { basePrice: { gt: 0 } } } }),
      tx.icalFeed.count({ where: { tenantId } }),
      tx.room.findFirst({
        where: { tenantId, active: true },
        orderBy: [{ name: 'asc' }, { id: 'asc' }],
        select: { id: true },
      }),
    ]);
    return { settings, subscription, mp, roomWithPrice, feeds, firstRoom };
  });

  const { settings } = data;
  const base = `/${tenantSlug}`;
  const items: OnboardingItem[] = [
    {
      key: 'contact',
      done: Boolean(settings?.addressLine?.trim() && settings.whatsappContact?.trim()),
      optional: false,
      href: `${base}/configuracoes`,
    },
    { key: 'rooms', done: data.roomWithPrice > 0, optional: false, href: `${base}/quartos` },
    {
      key: 'payments',
      done: data.mp > 0 || Boolean(settings?.pixKey?.trim() && settings.pixKeyType),
      optional: false,
      href: `${base}/configuracoes/pagamentos`,
    },
    {
      key: 'storefront',
      done: settings?.publicBookingEnabled === true,
      optional: false,
      href: `${base}/configuracoes`,
    },
    {
      key: 'calendars',
      done: data.feeds > 0,
      optional: true,
      href: data.firstRoom ? `${base}/quartos/${data.firstRoom.id}/calendarios` : `${base}/quartos`,
    },
  ];
  const requiredDone = items.filter((i) => !i.optional && i.done).length;
  const dismissed = data.subscription?.onboardingDismissedAt != null;

  return {
    items,
    requiredDone,
    requiredTotal: 4,
    visible: can(role, 'settings.manage') && requiredDone < 4 && !dismissed,
    storefrontUrl: `${getEnv().APP_URL.replace(/\/+$/, '')}/reservar/${tenantSlug}`,
  };
}

/** "Esconder": grava o momento no hotel. Dono e Gerente (`settings.manage`). */
export async function dismissOnboarding(headers: Headers, tenantSlug: string): Promise<void> {
  const { tenantId } = await requireMembership(headers, tenantSlug, 'settings.manage');
  await withTenant(tenantId, (tx) =>
    tx.subscription.update({ where: { tenantId }, data: { onboardingDismissedAt: new Date() } }),
  );
}
