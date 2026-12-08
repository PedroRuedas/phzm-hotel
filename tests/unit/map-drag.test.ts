import { describe, expect, it } from 'vitest';

import {
  applyDrag,
  barSpan,
  columnsFromPixels,
  rangeFromCells,
  sameRange,
} from '@/app/(app)/painel/[tenantSlug]/mapa/_lib/drag-math';
import { parseLocalDate } from '@/lib/dates';

const d = parseLocalDate;
const stay = { roomId: 'r101', checkIn: d('2026-12-10'), checkOut: d('2026-12-12') };

describe('applyDrag', () => {
  it('move: shifts both dates by the column delta and takes the target room', () => {
    expect(applyDrag(stay, { mode: 'move', deltaDays: 3, roomId: 'r102' })).toEqual({
      roomId: 'r102',
      checkIn: '2026-12-13',
      checkOut: '2026-12-15',
    });
    expect(applyDrag(stay, { mode: 'move', deltaDays: -12 })).toEqual({
      roomId: 'r101',
      checkIn: '2026-11-28',
      checkOut: '2026-11-30',
    });
  });

  it('move: crosses month and year boundaries via addDays', () => {
    const late = { roomId: 'r', checkIn: d('2026-12-30'), checkOut: d('2027-01-02') };
    expect(applyDrag(late, { mode: 'move', deltaDays: 2 })).toMatchObject({
      checkIn: '2027-01-01',
      checkOut: '2027-01-04',
    });
  });

  it('resize start: moves only check-in and keeps the room even if a target is given', () => {
    expect(applyDrag(stay, { mode: 'start', deltaDays: -2, roomId: 'r102' })).toEqual({
      roomId: 'r101',
      checkIn: '2026-12-08',
      checkOut: '2026-12-12',
    });
  });

  it('resize end: moves only check-out', () => {
    expect(applyDrag(stay, { mode: 'end', deltaDays: 4 })).toEqual({
      roomId: 'r101',
      checkIn: '2026-12-10',
      checkOut: '2026-12-16',
    });
  });

  it('resize clamps to at least 1 night on either handle', () => {
    expect(applyDrag(stay, { mode: 'start', deltaDays: 5 })).toMatchObject({
      checkIn: '2026-12-11',
      checkOut: '2026-12-12',
    });
    expect(applyDrag(stay, { mode: 'end', deltaDays: -5 })).toMatchObject({
      checkIn: '2026-12-10',
      checkOut: '2026-12-11',
    });
  });

  it('zero delta on the same room is unchanged', () => {
    const out = applyDrag(stay, { mode: 'move', deltaDays: 0, roomId: 'r101' });
    expect(sameRange(out, stay)).toBe(true);
    expect(sameRange(applyDrag(stay, { mode: 'move', deltaDays: 0, roomId: 'r102' }), stay)).toBe(
      false,
    );
  });
});

describe('columnsFromPixels', () => {
  it('rounds to the nearest whole column, never -0', () => {
    expect(columnsFromPixels(0, 60)).toBe(0);
    expect(Object.is(columnsFromPixels(-10, 60), 0)).toBe(true);
    expect(columnsFromPixels(29, 60)).toBe(0);
    expect(columnsFromPixels(31, 60)).toBe(1);
    expect(columnsFromPixels(-95, 60)).toBe(-2);
    expect(columnsFromPixels(180, 60)).toBe(3);
  });

  it('unknown column width means no movement', () => {
    expect(columnsFromPixels(500, 0)).toBe(0);
    expect(columnsFromPixels(500, Number.NaN)).toBe(0);
  });
});

describe('rangeFromCells', () => {
  const from = d('2026-12-01');
  it('cells are inclusive day indices; check-out is the day after the last cell', () => {
    expect(rangeFromCells(from, 9, 11)).toEqual({ checkIn: '2026-12-10', checkOut: '2026-12-13' });
  });
  it('works when dragged backwards and for a single cell (1 night)', () => {
    expect(rangeFromCells(from, 11, 9)).toEqual({ checkIn: '2026-12-10', checkOut: '2026-12-13' });
    expect(rangeFromCells(from, 0, 0)).toEqual({ checkIn: '2026-12-01', checkOut: '2026-12-02' });
  });
});

describe('barSpan (half-day sub-columns: a stay runs from mid check-in to mid check-out)', () => {
  const from = d('2026-12-01');
  it('inside the window', () => {
    expect(barSpan(from, 14, d('2026-12-03'), d('2026-12-05'))).toEqual({
      start: 5,
      end: 9,
      clippedStart: false,
      clippedEnd: false,
    });
  });
  it('clipped at both edges', () => {
    expect(barSpan(from, 14, d('2026-11-28'), d('2026-12-20'))).toEqual({
      start: 0,
      end: 28,
      clippedStart: true,
      clippedEnd: true,
    });
  });
  it('outside the window → null', () => {
    expect(barSpan(from, 14, d('2026-11-20'), d('2026-12-01'))).toBeNull();
    expect(barSpan(from, 14, d('2026-12-15'), d('2026-12-17'))).toBeNull();
  });
});
