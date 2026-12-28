import { describe, expect, it } from 'vitest';

import { subscriptionState } from '@/modules/billing/state';
import {
  bannerFor,
  paidUntilOf,
  pausedSinceLabel,
  payByLabel,
  paymentMethodLabel,
  paymentStatusLabel,
  statusText,
} from '@/modules/billing/status-text';

const TZ = 'America/Sao_Paulo';
// 10/03 às 22:00 em São Paulo já é 11/03 em UTC: a data tem de sair no fuso do hotel.
const PAID_UNTIL = new Date('2034-03-11T01:00:00.000Z');

describe('paidUntilOf', () => {
  const trialEndsAt = new Date('2034-02-01T12:00:00.000Z');
  const periodEnd = new Date('2034-05-01T12:00:00.000Z');
  it('no teste vale o fim do teste; nos outros estados, o fim do período pago', () => {
    expect(paidUntilOf('TRIAL', trialEndsAt, periodEnd)).toBe(trialEndsAt);
    expect(paidUntilOf('ACTIVE', trialEndsAt, periodEnd)).toBe(periodEnd);
    expect(paidUntilOf('PAST_DUE', trialEndsAt, null)).toBe(trialEndsAt);
  });
});

describe('statusText', () => {
  it('diz o estado em palavras, com a data DD/MM no fuso do hotel', () => {
    expect(statusText('TRIAL', PAID_UNTIL, TZ)).toBe('Em teste até 10/03');
    expect(statusText('ACTIVE', PAID_UNTIL, TZ)).toBe('Ativa até 10/03');
    expect(statusText('PAST_DUE', PAID_UNTIL, TZ)).toBe('Venceu em 10/03');
    expect(statusText('RESTRICTED', PAID_UNTIL, TZ)).toBe('Reservas pausadas desde 17/03');
    expect(statusText('SUSPENDED', PAID_UNTIL, TZ)).toBe('Suspensa');
  });
});

describe('payByLabel', () => {
  it('é o último dia de PAST_DUE: o vencimento mais 6 dias (o vencimento é o dia 1)', () => {
    expect(payByLabel(PAID_UNTIL, TZ)).toBe('16/03');
  });
});

describe('pausedSinceLabel', () => {
  it('é o primeiro dia de RESTRICTED, o dia seguinte ao "pague até"', () => {
    expect(pausedSinceLabel(PAID_UNTIL, TZ)).toBe('17/03');
  });
});

describe('as datas batem com o estado (state.ts)', () => {
  const dates = { trialEndsAt: PAID_UNTIL, currentPeriodEnd: PAID_UNTIL };
  it('no "pague até" ainda é PAST_DUE o dia todo; na "pausa", já é RESTRICTED', () => {
    // 16/03 23:59 e 17/03 00:01 em São Paulo (UTC−3).
    expect(subscriptionState(new Date('2034-03-17T02:59:00.000Z'), dates, TZ)).toBe('PAST_DUE');
    expect(subscriptionState(new Date('2034-03-17T03:01:00.000Z'), dates, TZ)).toBe('RESTRICTED');
  });
});

describe('bannerFor', () => {
  it('não há faixa em dia nem no teste', () => {
    expect(bannerFor('TRIAL', PAID_UNTIL, TZ)).toBeNull();
    expect(bannerFor('ACTIVE', PAID_UNTIL, TZ)).toBeNull();
    expect(bannerFor('CANCELLED' as never, PAID_UNTIL, TZ)).toBeNull();
  });
  it('usa o texto de cada estado de atraso', () => {
    expect(bannerFor('PAST_DUE', PAID_UNTIL, TZ)).toBe(
      'Sua assinatura venceu em 10/03. Pague até 16/03 para não pausar as reservas novas.',
    );
    expect(bannerFor('RESTRICTED', PAID_UNTIL, TZ)).toBe(
      'Reservas novas estão pausadas. Pague a assinatura para liberar.',
    );
    expect(bannerFor('SUSPENDED', PAID_UNTIL, TZ)).toBe(
      'Assinatura suspensa: o painel está só para consulta. Pague para voltar a usar tudo.',
    );
  });
});

describe('bannerFor com cartão (Fase 6B)', () => {
  const CARD =
    'A cobrança no cartão não passou. Atualize o cartão no Mercado Pago ou pague por Pix.';
  it('em atraso com cartão, a faixa diz que o cartão não passou e mantém o prazo', () => {
    const past = bannerFor('PAST_DUE', PAID_UNTIL, TZ, { hasCard: true });
    expect(past).toContain(CARD);
    expect(past).toContain('16/03');
    expect(bannerFor('RESTRICTED', PAID_UNTIL, TZ, { hasCard: true })).toContain(CARD);
    expect(bannerFor('SUSPENDED', PAID_UNTIL, TZ, { hasCard: true })).toContain(CARD);
  });
  it('em dia, com ou sem cartão, não há faixa; sem cartão o texto não muda', () => {
    expect(bannerFor('ACTIVE', PAID_UNTIL, TZ, { hasCard: true })).toBeNull();
    expect(bannerFor('TRIAL', PAID_UNTIL, TZ, { hasCard: true })).toBeNull();
    expect(bannerFor('PAST_DUE', PAID_UNTIL, TZ, { hasCard: false })).toBe(
      bannerFor('PAST_DUE', PAID_UNTIL, TZ),
    );
  });
});

describe('rótulos do histórico de pagamentos (Fase 6B)', () => {
  it('o método aparece em palavras; o cartão é "Cartão"', () => {
    expect(paymentMethodLabel('CARD_MP')).toBe('Cartão');
    expect(paymentMethodLabel('PIX_MP')).toBe('Pix');
    expect(paymentMethodLabel('MANUAL')).toBe('Pix manual');
  });
  it('estorno e contestação trocam o status; o resto segue o status da cobrança', () => {
    expect(paymentStatusLabel({ status: 'APPROVED', reversalStatus: 'refunded' })).toBe(
      'Estornado',
    );
    expect(paymentStatusLabel({ status: 'APPROVED', reversalStatus: 'charged_back' })).toBe(
      'Contestado',
    );
    expect(paymentStatusLabel({ status: 'APPROVED', reversalStatus: 'in_mediation' })).toBe(
      'Contestado',
    );
    expect(paymentStatusLabel({ status: 'APPROVED', reversalStatus: null })).toBe('Pago');
    expect(paymentStatusLabel({ status: 'PENDING', reversalStatus: null })).toBe(
      'Aguardando pagamento',
    );
    expect(paymentStatusLabel({ status: 'EXPIRED', reversalStatus: null })).toBe('Vencido');
    expect(paymentStatusLabel({ status: 'CANCELLED', reversalStatus: null })).toBe('Cancelado');
  });
});
