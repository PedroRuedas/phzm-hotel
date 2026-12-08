import { describe, expect, it } from 'vitest';

import { describePolicy } from '@/app/(app)/painel/[tenantSlug]/reservas/_lib/policy-text';
import { parseNewReservationQuery } from '@/app/(app)/painel/[tenantSlug]/reservas/nova/_lib/prefill';
import {
  clashes,
  initialDraft,
  nextDraft,
  withCheckIn,
} from '@/app/(app)/painel/[tenantSlug]/reservas/nova/_lib/stay-draft';
import type { LocalDate } from '@/lib/dates';

describe('describePolicy', () => {
  it('flexível: grátis até 1 dia antes, depois sem reembolso', () => {
    expect(describePolicy({ kind: 'FLEXIBLE', freeUntilDays: 1, refundPctAfter: 0 })).toBe(
      'Flexível. Cancelamento grátis até 1 dia antes da entrada. Depois disso, sem reembolso.',
    );
  });

  it('moderada: grátis até 7 dias antes, depois 50%', () => {
    expect(describePolicy({ kind: 'MODERATE', freeUntilDays: 7, refundPctAfter: 50 })).toBe(
      'Moderada. Cancelamento grátis até 7 dias antes da entrada. Depois disso, reembolso de 50% do valor pago.',
    );
  });

  it('não reembolsável', () => {
    expect(describePolicy({ kind: 'NON_REFUNDABLE', freeUntilDays: 0, refundPctAfter: 0 })).toBe(
      'Não reembolsável. Cancelando, o valor pago não é devolvido.',
    );
  });

  it('sem prazo grátis mas com reembolso parcial; e reembolso integral depois do prazo', () => {
    expect(describePolicy({ kind: 'MODERATE', freeUntilDays: 0, refundPctAfter: 30 })).toBe(
      'Moderada. Cancelando, reembolso de 30% do valor pago.',
    );
    expect(describePolicy({ kind: 'FLEXIBLE', freeUntilDays: 3, refundPctAfter: 100 })).toBe(
      'Flexível. Cancelamento grátis até 3 dias antes da entrada. Depois disso, reembolso integral.',
    );
  });
});

describe('parseNewReservationQuery', () => {
  const today = '2030-03-10' as LocalDate;
  const ROOM = '0f0e0d0c-0b0a-4009-8008-070605040302';
  const TYPE = '1f0e0d0c-0b0a-4009-8008-070605040302';
  const ctx = { today, rooms: [{ id: ROOM, roomTypeId: TYPE }] };

  it('vindo do mapa: quarto (com o tipo dele) e datas', () => {
    expect(
      parseNewReservationQuery({ quarto: ROOM, de: '2030-03-12', ate: '2030-03-15' }, ctx),
    ).toEqual({ roomId: ROOM, roomTypeId: TYPE, checkIn: '2030-03-12', checkOut: '2030-03-15' });
  });

  it('sem nada: hoje, uma noite, sem quarto', () => {
    expect(parseNewReservationQuery({}, ctx)).toEqual({
      checkIn: today,
      checkOut: '2030-03-11',
    });
  });

  it('só a entrada: uma noite a partir dela', () => {
    expect(parseNewReservationQuery({ de: '2030-04-01' }, ctx)).toEqual({
      checkIn: '2030-04-01',
      checkOut: '2030-04-02',
    });
  });

  it.each([
    [{ quarto: 'nao-e-uuid' }],
    [{ quarto: '2f0e0d0c-0b0a-4009-8008-070605040302' }], // quarto de outro hotel / inativo
    [{ quarto: [ROOM, ROOM] }],
  ])('quarto inválido é ignorado: %j', (raw) => {
    expect(parseNewReservationQuery(raw, ctx)).toEqual({
      checkIn: today,
      checkOut: '2030-03-11',
    });
  });

  it.each([
    [{ de: '2030-02-30', ate: '2030-03-02' }],
    [{ de: '2030-03-12', ate: '2030-03-12' }],
    [{ de: '2030-03-12', ate: '2030-03-11' }],
    [{ de: 'ontem', ate: 'amanhã' }],
    [{ de: ['2030-03-12', '2030-03-13'] }],
  ])('datas inválidas caem no padrão, sem lançar: %j', (raw) => {
    expect(parseNewReservationQuery(raw, ctx)).toEqual({
      checkIn: today,
      checkOut: '2030-03-11',
    });
  });
});

describe('rascunho de estadia', () => {
  const type = (id: string, rooms: string[]) => ({
    id,
    name: id,
    baseOccupancy: 2,
    maxOccupancy: 3,
    rooms: rooms.map((r) => ({ id: r, name: r })),
    plans: [{ id: `${id}-plan`, name: 'Tarifa padrão' }],
  });
  const types = [type('std', ['101']), type('sup', ['102', '103'])];
  const base = initialDraft(0, types, { checkIn: '2030-01-10', checkOut: '2030-01-12' });

  it('quarto vindo do mapa fica (escolha da pessoa, não troca sozinho)', () => {
    expect(
      initialDraft(0, types, {
        roomTypeId: 'sup',
        roomId: '103',
        checkIn: '2030-01-10',
        checkOut: '2030-01-12',
      }),
    ).toMatchObject({ roomTypeId: 'sup', roomId: '103', autoRoom: false });
    expect(base).toMatchObject({ roomTypeId: 'std', roomId: '101', autoRoom: true });
  });

  it('entrada depois da saída empurra a saída para o dia seguinte', () => {
    expect(withCheckIn(base, '2030-01-15')).toMatchObject({
      checkIn: '2030-01-15',
      checkOut: '2030-01-16',
    });
    expect(withCheckIn(base, '2030-01-11').checkOut).toBe('2030-01-12');
  });

  it('próxima estadia evita quarto já usado, trocando de tipo se preciso', () => {
    expect(nextDraft(1, base, types, ['101'])).toMatchObject({
      key: 1,
      roomTypeId: 'sup',
      roomId: '102',
      checkIn: '2030-01-10',
    });
  });

  it('mesmo quarto com noites em comum conflita; encostar não', () => {
    const a = { roomId: '101', checkIn: '2030-01-10', checkOut: '2030-01-12' };
    expect(clashes({ ...a, checkIn: '2030-01-11', checkOut: '2030-01-13' }, [a])).toBe(true);
    expect(clashes({ ...a, checkIn: '2030-01-12', checkOut: '2030-01-13' }, [a])).toBe(false);
    expect(clashes({ ...a, roomId: '102' }, [a])).toBe(false);
  });
});
