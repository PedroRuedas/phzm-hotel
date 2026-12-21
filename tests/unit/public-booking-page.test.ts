import { renderToReadableStream } from 'react-dom/server';
import { expect, it, vi } from 'vitest';

import PublicBookingPage from '@/app/(public-booking)/reservar/[tenantSlug]/page';
import { getPublicHotelView } from '@/modules/public-hotel/public-hotel';

vi.mock('@/modules/booking/public-search', () => ({
  getPublicBookingPage: async () => ({ name: 'Hotel', settings: {}, bookable: true }),
}));
vi.mock('@/modules/public-hotel/public-hotel', () => ({
  getPublicHotelView: vi.fn(async () => null),
}));
vi.mock('@/app/(public-booking)/reservar/[tenantSlug]/_components/building-map-3d', () => ({
  BuildingMap3D: () => null,
}));
// A planta é renderizada dentro do fluxo (que compartilha o carrinho com ela).
vi.mock('@/app/(public-booking)/reservar/[tenantSlug]/booking-flow', () => ({
  BookingFlow: ({ children }: { children?: React.ReactNode }) => children,
}));
vi.mock('@/app/(public-booking)/reservar/[tenantSlug]/public-header', () => ({
  PublicHeader: () => null,
}));

it.each([
  { searchParams: { adultos: '2', criancas: '1' }, guests: 3 },
  { searchParams: {}, guests: 2 },
  { searchParams: { adultos: '01', criancas: '7' }, guests: 2 },
  { searchParams: { adultos: ['1', '3'], criancas: '1' }, guests: 3 },
])(
  'busca tarifas no mapa para $guests hóspedes com $searchParams',
  async ({ searchParams, guests }) => {
    vi.mocked(getPublicHotelView).mockClear();
    const page = await PublicBookingPage({
      params: Promise.resolve({ tenantSlug: 'hotel' }),
      searchParams: Promise.resolve(searchParams),
    });
    const rendered = await renderToReadableStream(page);
    await rendered.allReady;

    expect(getPublicHotelView).toHaveBeenCalledExactlyOnceWith(
      'hotel',
      expect.objectContaining({ guests }),
    );
  },
);
