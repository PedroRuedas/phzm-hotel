import { renderToStaticMarkup, renderToReadableStream } from 'react-dom/server';
import { expect, it, vi } from 'vitest';

import PublicBookingPage from '@/app/(public-booking)/reservar/[tenantSlug]/page';
import WidgetPage from '@/app/(public-booking)/reservar/[tenantSlug]/widget/page';
import { getPublicHotelView } from '@/modules/public-hotel/public-hotel';

const { bookingPage, bookingFlow } = vi.hoisted(() => ({
  bookingPage: vi.fn(
    async (): Promise<{
      name: string;
      settings: object;
      bookable: boolean;
      today: string;
    } | null> => ({ name: 'Hotel', settings: {}, bookable: true, today: '2035-01-05' }),
  ),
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
  { searchParams: { adults: '6', children: '4' }, guests: 10 },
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
  bookingPage.mockResolvedValueOnce({
    name: 'Hotel',
    settings: {},
    bookable: false,
    today: '2035-01-05',
  });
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

it.each([
  [{}, '2035-01-05', '2035-01-06', undefined, undefined],
  [
    { checkIn: '2035-01-07', checkOut: '2035-01-09', adults: '3', children: '1' },
    '2035-01-07',
    '2035-01-09',
    '3',
    '1',
  ],
  [
    { de: '2035-01-07', ate: '2035-01-09', adultos: '3', criancas: '1' },
    '2035-01-07',
    '2035-01-09',
    '3',
    '1',
  ],
  [
    { checkIn: '2035-02-30', checkOut: '9999-12-31' },
    '2035-01-05',
    '2035-01-06',
    undefined,
    undefined,
  ],
] as const)(
  'normaliza a busca inicial %j',
  async (searchParams, checkIn, checkOut, adults, children) => {
    const page = await PublicBookingPage({
      params: Promise.resolve({ tenantSlug: 'hotel' }),
      searchParams: Promise.resolve(searchParams),
    });
    const rendered = await renderToReadableStream(page);
    await rendered.allReady;
    expect(bookingFlow).toHaveBeenLastCalledWith(
      expect.objectContaining({ initial: { checkIn, checkOut, adults, children } }),
      undefined,
    );
    expect(getPublicHotelView).toHaveBeenLastCalledWith(
      'hotel',
      expect.objectContaining({ checkIn, checkOut }),
    );
  },
);

it('widget usa as datas do hotel e envia uma busca GET em outra aba', async () => {
  const page = await WidgetPage({ params: Promise.resolve({ tenantSlug: 'hotel' }) });
  const html = renderToStaticMarkup(page);
  expect(html).toContain('action="/reservar/hotel"');
  expect(html).toContain('method="get"');
  expect(html).toContain('target="_blank"');
  expect(html).toContain('rel="noopener noreferrer"');
  expect(html).toContain('value="2035-01-05"');
  expect(html).toContain('value="2035-01-06"');
  expect(html).toContain('Ver disponibilidade e reservar');
  expect(html).toContain('<option value="6">6 adultos</option>');
  expect(html).not.toContain('7 adultos');
  expect(html).toContain('<option value="4">4 crianças</option>');
  expect(html).not.toContain('5 crianças');
});

it('widget restrito exibe aviso sem formulário e hotel oculto gera 404', async () => {
  bookingPage.mockResolvedValueOnce({
    name: 'Hotel',
    settings: {},
    bookable: false,
    today: '2035-01-05',
  });
  const props = { params: Promise.resolve({ tenantSlug: 'hotel-restrito' }) };
  const html = renderToStaticMarkup(await WidgetPage(props));
  expect(html).toContain('Reservas indisponíveis no momento');
  expect(html).not.toContain('<form');
  bookingPage.mockResolvedValueOnce(null);
  await expect(WidgetPage(props)).rejects.toThrow('NEXT_HTTP_ERROR_FALLBACK;404');
});
