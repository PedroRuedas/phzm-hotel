import { renderToStaticMarkup, renderToReadableStream } from 'react-dom/server';
import { expect, it, vi } from 'vitest';

import PublicBookingPage from '@/app/(public-booking)/reservar/[tenantSlug]/page';
import { getPublicHotelView } from '@/modules/public-hotel/public-hotel';

const { bookingPage, bookingFlow } = vi.hoisted(() => ({
  bookingPage: vi.fn(async () => ({ name: 'Hotel', settings: {}, bookable: true })),
  bookingFlow: vi.fn(({ children }: { children?: React.ReactNode }) => children),
}));
vi.mock('@/modules/booking/public-search', () => ({ getPublicBookingPage: bookingPage }));
vi.mock('@/modules/public-hotel/public-hotel', () => ({
  getPublicHotelView: vi.fn(async () => null),
}));
vi.mock('@/app/(public-booking)/reservar/[tenantSlug]/_components/building-map-3d', () => ({
  BuildingMap3D: () => null,
}));
// A planta é renderizada dentro do fluxo (que compartilha o carrinho com ela).
vi.mock('@/app/(public-booking)/reservar/[tenantSlug]/booking-flow', () => ({
  BookingFlow: bookingFlow,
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

it('vitrine restrita exibe aviso e não renderiza o fluxo de reserva', async () => {
  bookingPage.mockResolvedValueOnce({ name: 'Hotel', settings: {}, bookable: false });
  bookingFlow.mockClear();
  vi.mocked(getPublicHotelView).mockClear();
  const page = await PublicBookingPage({
    params: Promise.resolve({ tenantSlug: 'hotel-restrito' }),
    searchParams: Promise.resolve({}),
  });
  const html = renderToStaticMarkup(page);
  expect(html).toContain(
    'Reservas indisponíveis no momento. Fale com o hotel pelo WhatsApp ou telefone.',
  );
  expect(bookingFlow).not.toHaveBeenCalled();
  expect(getPublicHotelView).not.toHaveBeenCalled();
});
