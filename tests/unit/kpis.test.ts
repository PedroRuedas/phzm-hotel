import { describe, expect, it } from 'vitest';

import { addDays, type LocalDate } from '@/lib/dates';
import { csvCell, indicatorsCsv } from '@/modules/dashboard/csv';
import { computeKpis, type KpiDataset, resolvePeriod } from '@/modules/dashboard/kpis';

const FROM = '2034-03-01' as LocalDate;
const TO = '2034-03-31' as LocalDate; // 30 dias: [01/03, 31/03)

/**
 * Dataset fixo: 10 quartos × 30 dias, 20 noites de manutenção → 280 disponíveis. 140 noites
 * vendidas a R$ 200,00 (R$ 28.000,00) e 14 noites de calendário externo.
 */
function fixed(): KpiDataset {
  const roomNights: KpiDataset['roomNights'] = [];
  // 7 reservas de 20 noites: 4 do site, 3 do Booking.
  for (let r = 0; r < 7; r++) {
    for (let n = 0; n < 20; n++) {
      roomNights.push({
        date: addDays(FROM, n),
        amount: 20000,
        channel: r < 4 ? 'DIRECT' : 'BOOKING',
        reservationId: `res-${r}`,
        sold: true,
      });
    }
  }
  return {
    from: FROM,
    to: TO,
    activeRooms: 10,
    maintenanceNights: 20,
    externalNights: 14,
    roomNights,
    extras: [
      { date: FROM, amount: 1000 },
      { date: addDays(FROM, 3), amount: 2000 },
    ],
    cash: [
      { amount: 30000, isRefund: false, method: 'PIX_MP', date: FROM, code: 'ABC123' },
      { amount: 20000, isRefund: false, method: 'CASH', date: FROM, code: 'ABC123' },
      { amount: 5000, isRefund: true, method: 'PIX_MP', date: FROM, code: 'ABC123' },
    ],
  };
}

describe('computeKpis', () => {
  it('calcula ocupação, ADR, RevPAR, diárias, consumos e caixa do dataset fixo', () => {
    const k = computeKpis(fixed());
    expect(k.availableNights).toBe(280);
    expect(k.soldNights).toBe(140);
    expect(k.externalNights).toBe(14);
    expect(k.occupancy).toBeCloseTo(0.55, 10);
    expect(k.roomsRevenue).toBe(2_800_000);
    expect(k.adr).toBe(20000);
    expect(k.revpar).toBe(10000);
    expect(k.extrasRevenue).toBe(3000);
    expect(k.cashIn).toBe(45000);
  });

  it('agrupa caixa líquido e contagem de recebimentos por todos os meios', () => {
    const k = computeKpis(fixed());
    expect(k.cashByMethod).toEqual([
      { method: 'PIX_MANUAL', total: 0, count: 0 },
      { method: 'PIX_MP', total: 25000, count: 1 },
      { method: 'CASH', total: 20000, count: 1 },
      { method: 'CARD_DESK', total: 0, count: 0 },
      { method: 'TRANSFER', total: 0, count: 0 },
    ]);
    expect(k.cashByMethod.reduce((sum, row) => sum + row.total, 0)).toBe(k.cashIn);
  });

  it('agrupa estornos sem recebimentos no período', () => {
    const dataset = fixed();
    dataset.cash = [dataset.cash[2]!];
    expect(computeKpis(dataset).cashByMethod).toContainEqual({
      method: 'PIX_MP',
      total: -5000,
      count: 0,
    });
  });

  it('agrupa reservas e receita por canal', () => {
    const k = computeKpis(fixed());
    expect(k.byChannel).toEqual([
      { channel: 'DIRECT', reservations: 4, revenue: 1_600_000 },
      { channel: 'BOOKING', reservations: 3, revenue: 1_200_000 },
    ]);
  });

  it('dá uma ocupação por dia do período', () => {
    const k = computeKpis(fixed());
    expect(k.occupancyByDay).toHaveLength(30);
    // Dia 1: 7 vendidas de 10 quartos (sem detalhe diário de bloqueios).
    expect(k.occupancyByDay[0]).toEqual({ date: FROM, pct: 0.7 });
    expect(k.occupancyByDay[29]).toEqual({ date: addDays(FROM, 29), pct: 0 });
  });

  it('usa a manutenção e o externo de cada dia quando vêm detalhados', () => {
    const k = computeKpis({
      ...fixed(),
      byDay: [{ date: FROM, maintenance: 3, external: 0 }],
    });
    expect(k.occupancyByDay[0]).toEqual({ date: FROM, pct: 1 });
  });

  it('ignora noites e consumos fora do período', () => {
    const d = fixed();
    d.roomNights.push({
      date: TO,
      amount: 99999,
      channel: 'DESK',
      reservationId: 'fora',
      sold: true,
    });
    d.extras.push({ date: addDays(FROM, -1), amount: 777 });
    const k = computeKpis(d);
    expect(k.soldNights).toBe(140);
    expect(k.extrasRevenue).toBe(3000);
    expect(k.byChannel.map((c) => c.channel)).not.toContain('DESK');
  });

  it('diária cobrada e não usada é receita, mas não noite vendida nem reserva do canal', () => {
    const d = fixed();
    d.roomNights.push(
      { date: FROM, amount: 50000, channel: 'DESK', reservationId: 'saiu-antes', sold: false },
      {
        date: addDays(FROM, 1),
        amount: 50000,
        channel: 'DIRECT',
        reservationId: 'res-0',
        sold: false,
      },
    );
    const k = computeKpis(d);
    expect(k.soldNights).toBe(140);
    expect(k.roomsRevenue).toBe(2_900_000);
    expect(k.occupancy).toBeCloseTo(0.55, 10);
    // ADR = receita de diárias ÷ vendidas.
    expect(k.adr).toBe(Math.round(2_900_000 / 140));
    expect(k.occupancyByDay[0]).toEqual({ date: FROM, pct: 0.7 });
    expect(k.byChannel).toEqual([
      { channel: 'DIRECT', reservations: 4, revenue: 1_650_000 },
      { channel: 'BOOKING', reservations: 3, revenue: 1_200_000 },
      { channel: 'DESK', reservations: 0, revenue: 50000 },
    ]);
  });

  it('período sem noites disponíveis: todas as razões são 0', () => {
    const k = computeKpis({
      ...fixed(),
      activeRooms: 0,
      maintenanceNights: 0,
      externalNights: 0,
      roomNights: [],
    });
    expect(k.availableNights).toBe(0);
    expect(k.occupancy).toBe(0);
    expect(k.adr).toBe(0);
    expect(k.revpar).toBe(0);
    expect(k.occupancyByDay.every((d) => d.pct === 0)).toBe(true);
  });

  it('noites vendidas sem disponíveis (manutenção cobre tudo) não dividem por zero', () => {
    const k = computeKpis({ ...fixed(), activeRooms: 1, maintenanceNights: 30 });
    expect(k.availableNights).toBe(0);
    expect(k.occupancy).toBe(0);
    expect(k.revpar).toBe(0);
    expect(k.adr).toBe(20000);
  });
});

describe('resolvePeriod', () => {
  const today = '2034-03-15' as LocalDate;

  it('padrão é este mês inteiro', () => {
    expect(resolvePeriod({}, today)).toMatchObject({
      preset: 'mes',
      from: '2034-03-01',
      to: '2034-04-01',
    });
  });

  it('hoje, últimos 7 dias e mês passado', () => {
    expect(resolvePeriod({ periodo: 'hoje' }, today)).toMatchObject({
      from: '2034-03-15',
      to: '2034-03-16',
    });
    expect(resolvePeriod({ periodo: '7d' }, today)).toMatchObject({
      from: '2034-03-09',
      to: '2034-03-16',
    });
    expect(resolvePeriod({ periodo: 'mes-passado' }, today)).toMatchObject({
      from: '2034-02-01',
      to: '2034-03-01',
    });
    expect(resolvePeriod({ periodo: 'mes-passado' }, '2034-01-10' as LocalDate)).toMatchObject({
      from: '2033-12-01',
      to: '2034-01-01',
    });
  });

  it('datas escolhidas: "até" inclusive na tela, exclusivo no período', () => {
    expect(resolvePeriod({ de: '2034-01-01', ate: '2034-01-31' }, today)).toMatchObject({
      preset: 'datas',
      from: '2034-01-01',
      to: '2034-02-01',
      error: null,
    });
  });

  it('datas inválidas, invertidas ou mais de 366 dias: volta ao mês com aviso', () => {
    for (const q of [
      { de: '2034-02-30', ate: '2034-03-01' },
      { de: '2034-03-10', ate: '2034-03-01' },
      { de: '2033-01-01', ate: '2034-01-02' },
    ]) {
      const p = resolvePeriod(q, today);
      expect(p.from).toBe('2034-03-01');
      expect(p.error).toEqual(expect.any(String));
    }
    // Exatamente 366 dias ainda vale.
    expect(resolvePeriod({ de: '2033-01-01', ate: '2034-01-01' }, today).error).toBeNull();
  });
});

describe('indicatorsCsv', () => {
  it('protege fórmulas e escapa caracteres de CSV', () => {
    for (const value of ['=1+1', '+1', '-1', '@SUM(A1)', '  =1', '\ttexto', '\rtexto']) {
      expect(csvCell(value)).toBe(`"'${value}"`);
    }
    expect(csvCell('A;"B"')).toBe('"A;""B"""');
    expect(csvCell(-5000)).toBe('-5000');
  });

  it('inclui BOM, resumo, pagamentos, estornos e código protegido', () => {
    const data = fixed();
    data.cash[0]!.code = '=1+1';
    const csv = indicatorsCsv(data);
    expect(csv.charCodeAt(0)).toBe(0xfeff);
    expect(csv).toContain('"Resumo";"Caixa líquido";"2034-03-01";"2034-03-30";"";2;45000');
    expect(csv).toContain(`"Recebimento";"PIX_MP";"2034-03-01";"2034-03-01";"'=1+1";1;30000`);
    expect(csv).toContain('"Estorno";"PIX_MP";"2034-03-01";"2034-03-01";"ABC123";1;-5000');
  });
});
