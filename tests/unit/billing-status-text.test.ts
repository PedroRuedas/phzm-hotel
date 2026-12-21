import { describe, expect, it } from 'vitest';

import { bannerFor, paidUntilOf, payByLabel, statusText } from '@/modules/billing/status-text';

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
  it('é o vencimento mais 7 dias', () => {
    expect(payByLabel(PAID_UNTIL, TZ)).toBe('17/03');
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
      'Sua assinatura venceu em 10/03. Pague até 17/03 para não pausar as reservas novas.',
    );
    expect(bannerFor('RESTRICTED', PAID_UNTIL, TZ)).toBe(
      'Reservas novas estão pausadas. Pague a assinatura para liberar.',
    );
    expect(bannerFor('SUSPENDED', PAID_UNTIL, TZ)).toBe(
      'Assinatura suspensa: o painel está só para consulta. Pague para voltar a usar tudo.',
    );
  });
});
