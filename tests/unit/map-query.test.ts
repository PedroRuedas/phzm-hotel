import { describe, expect, it } from 'vitest';

import { dayBuckets } from '@/app/(app)/painel/[tenantSlug]/mapa/_lib/day-buckets';
import { mapHref, parseMapQuery } from '@/app/(app)/painel/[tenantSlug]/mapa/_lib/query';
import { parseLocalDate } from '@/lib/dates';
import type { MapBar } from '@/modules/reservations/map-view';

const d = parseLocalDate;

describe('parseMapQuery', () => {
  it('reads ?de and ?dias', () => {
    expect(parseMapQuery({ de: '2026-12-01', dias: '30' })).toEqual({
      from: '2026-12-01',
      days: 30,
    });
  });

  it('defaults: no from (hotel today) and 14 days', () => {
    expect(parseMapQuery({})).toEqual({ days: 14 });
  });

  it('invalid values fall back to the defaults without throwing', () => {
    expect(parseMapQuery({ de: '2026-02-30', dias: '7' })).toEqual({ days: 14 });
    expect(parseMapQuery({ de: 'ontem', dias: 'muitos' })).toEqual({ days: 14 });
    expect(parseMapQuery({ de: ['2026-12-01', '2026-12-02'], dias: ['30'] })).toEqual({
      days: 14,
    });
    expect(parseMapQuery({ de: '2026-12-05', dias: '15' })).toEqual({
      from: '2026-12-05',
      days: 14,
    });
  });
});

describe('mapHref', () => {
  it('builds the query string, omitting the defaults', () => {
    expect(mapHref('pousada', { from: d('2026-12-08'), days: 14 })).toBe(
      '/painel/pousada/mapa?de=2026-12-08',
    );
    expect(mapHref('pousada', { from: d('2026-12-08'), days: 30 })).toBe(
      '/painel/pousada/mapa?de=2026-12-08&dias=30',
    );
    expect(mapHref('pousada', { days: 30 })).toBe('/painel/pousada/mapa?dias=30');
    expect(mapHref('pousada', { days: 14 })).toBe('/painel/pousada/mapa');
  });
});

describe('dayBuckets', () => {
  function bar(id: string, start: string, end: string): MapBar {
    return { occupancyId: id, roomId: 'r', startDate: d(start), endDate: d(end), kind: 'STAY' };
  }
  const bars = [
    bar('arrives', '2026-12-10', '2026-12-12'),
    bar('stays', '2026-12-08', '2026-12-13'),
    bar('leaves', '2026-12-07', '2026-12-10'),
    bar('later', '2026-12-11', '2026-12-12'),
  ];

  it('splits a day into arrivals, in-house and departures', () => {
    const b = dayBuckets(bars, d('2026-12-10'));
    expect(b.arrivals.map((x) => x.occupancyId)).toEqual(['arrives']);
    expect(b.inHouse.map((x) => x.occupancyId)).toEqual(['stays']);
    expect(b.departures.map((x) => x.occupancyId)).toEqual(['leaves']);
  });
});
