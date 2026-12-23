import { renderToStaticMarkup } from 'react-dom/server';
import { describe, expect, it, vi } from 'vitest';

import RoomCalendarsPage from '@/app/(app)/[tenantSlug]/quartos/[roomId]/calendarios/page';

const { tenantContext, calendars } = vi.hoisted(() => ({
  tenantContext: vi.fn(),
  calendars: vi.fn(),
}));
vi.mock('next/headers', () => ({ headers: async () => new Headers() }));
vi.mock('@/server/tenant-context', () => ({ getTenantContext: tenantContext }));
vi.mock('@/modules/ical/feeds', () => ({ getRoomCalendars: calendars }));
vi.mock('@/app/(app)/[tenantSlug]/quartos/[roomId]/calendarios/calendar-forms', () => ({
  AddFeedForm: () => null,
  ExportLink: () => null,
  RemoveFeedForm: () => null,
  SyncFeedForm: () => null,
}));

describe('links de exportação dos calendários', () => {
  const suspendedMessage =
    'A assinatura está suspensa. Novos links de exportação só podem ser gerados após regularizar a assinatura.';
  const encryptionMessage = 'Os links aparecem depois que a chave de cifra for configurada.';
  const permissionMessage = 'O dono ou o gerente ainda não abriram esta tela';

  it.each([
    { status: 'SUSPENDED', canManage: true, encryptionReady: true, message: suspendedMessage },
    { status: 'SUSPENDED', canManage: false, encryptionReady: true, message: suspendedMessage },
    { status: 'ACTIVE', canManage: true, encryptionReady: false, message: encryptionMessage },
    { status: 'ACTIVE', canManage: false, encryptionReady: true, message: permissionMessage },
  ])('exibe o motivo correto para $status (gerencia: $canManage)', async (input) => {
    tenantContext.mockResolvedValue({
      role: input.canManage ? 'manager' : 'front_desk',
      tenant: { status: input.status, timezone: 'America/Sao_Paulo' },
    });
    calendars.mockResolvedValue({
      room: { id: '101', name: '101' },
      feeds: [],
      exports: [],
      canManage: input.canManage,
      encryptionReady: input.encryptionReady,
    });
    const page = await RoomCalendarsPage({
      params: Promise.resolve({ tenantSlug: 'hotel', roomId: '101' }),
      searchParams: Promise.resolve({}),
    });
    const html = renderToStaticMarkup(page);
    expect(html).toContain(input.message);
    for (const message of [suspendedMessage, encryptionMessage, permissionMessage]) {
      if (message !== input.message) expect(html).not.toContain(message);
    }
  });
});
