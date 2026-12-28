import { describe, expect, it } from 'vitest';

import type { BillingNotificationKind } from '@/generated/prisma/enums';
import { buildBillingEmail } from '@/modules/billing/billing-emails';
import type { BillingNotificationData } from '@/modules/billing/notifications';
import { payByLabel } from '@/modules/billing/status-text';

const TZ = 'America/Sao_Paulo';
const PAID_UNTIL = '2027-01-10T03:00:00.000Z';
const CARD_PHRASE =
  'A cobrança no cartão não passou. Atualize o cartão no Mercado Pago ou pague por Pix.';

function build(
  kind: BillingNotificationKind,
  data: BillingNotificationData,
  over: Partial<{ hotelName: string; hasCard: boolean; replyTo: string }> = {},
) {
  return buildBillingEmail(kind, {
    hotelName: over.hotelName ?? 'Pousada Sol',
    slug: 'pousada-sol',
    appUrl: 'https://phzm.com.br',
    timezone: TZ,
    hasCard: over.hasCard ?? false,
    ...(over.replyTo ? { replyTo: over.replyTo } : {}),
    data,
  });
}

describe('buildBillingEmail: assuntos', () => {
  it('DUE_SOON com 3 dias e no singular com 1 dia', () => {
    expect(build('DUE_SOON', { paidUntil: PAID_UNTIL, days: 3 }).subject).toBe(
      'Sua assinatura do Phzm Hotel vence em 3 dias',
    );
    expect(build('DUE_SOON', { paidUntil: PAID_UNTIL, days: 1 }).subject).toBe(
      'Sua assinatura do Phzm Hotel vence em 1 dia',
    );
  });

  it('PAST_DUE', () => {
    expect(build('PAST_DUE', { paidUntil: PAID_UNTIL }).subject).toBe(
      'Pagamento em atraso: Pousada Sol',
    );
  });

  it('RESTRICTED', () => {
    expect(build('RESTRICTED', { paidUntil: PAID_UNTIL }).subject).toBe(
      'Reservas novas bloqueadas: Pousada Sol',
    );
  });

  it('SUSPENDED', () => {
    expect(build('SUSPENDED', { paidUntil: PAID_UNTIL }).subject).toBe(
      'Painel suspenso: Pousada Sol',
    );
  });

  it('PAYMENT_CONFIRMED com a data do fim do período no fuso do hotel', () => {
    // 01:00 UTC de 11/02 ainda é 10/02 em São Paulo.
    const email = build('PAYMENT_CONFIRMED', {
      amount: 19900,
      periodEnd: '2027-02-11T01:00:00.000Z',
      plan: 'POUSADA',
    });
    expect(email.subject).toBe('Pagamento confirmado: Pousada Sol até 10/02/2027');
    expect(email.text).toContain('R$ 199');
    expect(email.text).toContain('Pousada');
  });

  it('CARD_PAYMENT_FAILED', () => {
    expect(build('CARD_PAYMENT_FAILED', {}).subject).toBe('A cobrança no cartão não passou');
  });

  it('CARD_CANCELLED', () => {
    expect(build('CARD_CANCELLED', {}).subject).toBe(
      'A cobrança automática no cartão foi cancelada',
    );
  });

  it('TERMS_UPDATED com a data de vigência e o botão para os termos atualizados', () => {
    const email = build('TERMS_UPDATED', {
      version: '2027-02-01',
      effectiveAt: '2027-02-01T03:00:00.000Z',
    });
    expect(email.subject).toBe('Os Termos de uso do Phzm Hotel vão mudar em 01/02/2027');
    expect(email.html).toContain('https://phzm.com.br/pousada-sol/termos-atualizados');
    expect(email.text).toContain('https://phzm.com.br/pousada-sol/termos-atualizados');
  });
});

describe('buildBillingEmail: corpo', () => {
  it('escapa o nome do hotel no HTML', () => {
    const email = build('PAST_DUE', { paidUntil: PAID_UNTIL }, { hotelName: '<script>x</script>' });
    expect(email.html).toContain('&lt;script&gt;');
    expect(email.html).not.toContain('<script>');
  });

  it('o atraso usa o mesmo "pague até" da faixa', () => {
    const email = build('PAST_DUE', { paidUntil: PAID_UNTIL });
    expect(email.text).toContain(payByLabel(new Date(PAID_UNTIL), TZ));
  });

  it('com cartão, o atraso traz a frase do cartão; sem cartão, não', () => {
    expect(build('PAST_DUE', { paidUntil: PAID_UNTIL }, { hasCard: true }).text).toContain(
      CARD_PHRASE,
    );
    expect(build('PAST_DUE', { paidUntil: PAID_UNTIL }, { hasCard: false }).text).not.toContain(
      CARD_PHRASE,
    );
  });

  it('botão para a página Assinatura e reply-to no rodapé quando houver', () => {
    const email = build('SUSPENDED', { paidUntil: PAID_UNTIL }, { replyTo: 'suporte@phzm.com.br' });
    expect(email.html).toContain('href="https://phzm.com.br/pousada-sol/assinatura"');
    expect(email.text).toContain('suporte@phzm.com.br');
    expect(build('SUSPENDED', { paidUntil: PAID_UNTIL }).text).not.toContain('suporte@');
  });
});
