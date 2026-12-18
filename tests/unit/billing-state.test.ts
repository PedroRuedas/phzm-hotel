import { describe, expect, it } from 'vitest';

import { subscriptionState } from '@/modules/billing/state';

const TZ = 'America/Sao_Paulo';
// Meia-noite local de 10/01/2027 em São Paulo (UTC-3).
const trialEndsAt = new Date('2027-01-10T03:00:00Z');
const trial = { trialEndsAt, currentPeriodEnd: null };
/** Meio-dia local (São Paulo) da data dada. */
const noon = (iso: string) => new Date(`${iso}T12:00:00-03:00`);

describe('subscriptionState', () => {
  it('antes do fim do teste é TRIAL', () => {
    expect(subscriptionState(noon('2027-01-09'), trial, TZ)).toBe('TRIAL');
    expect(subscriptionState(new Date('2027-01-10T02:59:59Z'), trial, TZ)).toBe('TRIAL');
  });

  it('no dia do vencimento é o dia 1 de atraso (PAST_DUE)', () => {
    expect(subscriptionState(noon('2027-01-10'), trial, TZ)).toBe('PAST_DUE');
  });

  it('o dia 7 ainda é PAST_DUE e o dia 8 é RESTRICTED', () => {
    expect(subscriptionState(noon('2027-01-16'), trial, TZ)).toBe('PAST_DUE');
    expect(subscriptionState(new Date('2027-01-17T02:59:59Z'), trial, TZ)).toBe('PAST_DUE');
    expect(subscriptionState(new Date('2027-01-17T03:00:00Z'), trial, TZ)).toBe('RESTRICTED');
  });

  it('o dia 59 é RESTRICTED e o dia 60 é SUSPENDED', () => {
    // dia 59 = 10/01 + 58 dias = 09/03; dia 60 = 10/03.
    expect(subscriptionState(noon('2027-03-09'), trial, TZ)).toBe('RESTRICTED');
    expect(subscriptionState(noon('2027-03-10'), trial, TZ)).toBe('SUSPENDED');
    expect(subscriptionState(noon('2028-01-01'), trial, TZ)).toBe('SUSPENDED');
  });

  it('os dias contam no fuso do hotel, não em UTC', () => {
    // 23:30 local de 09/01 já é 10/01 em UTC, mas no hotel ainda é teste.
    expect(subscriptionState(new Date('2027-01-10T02:30:00Z'), trial, TZ)).toBe('TRIAL');
  });

  it('com currentPeriodEnd no futuro é ACTIVE, mesmo depois do teste', () => {
    const dates = { trialEndsAt, currentPeriodEnd: new Date('2027-04-10T03:00:00Z') };
    expect(subscriptionState(noon('2027-03-20'), dates, TZ)).toBe('ACTIVE');
  });

  it('com currentPeriodEnd vencido há 8 dias é RESTRICTED (o teste não conta mais)', () => {
    const dates = {
      trialEndsAt: new Date('2027-12-31T03:00:00Z'),
      currentPeriodEnd: new Date('2027-04-10T03:00:00Z'),
    };
    expect(subscriptionState(noon('2027-04-17'), dates, TZ)).toBe('RESTRICTED');
    expect(subscriptionState(noon('2027-04-16'), dates, TZ)).toBe('PAST_DUE');
  });
});
