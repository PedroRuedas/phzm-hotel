/**
 * Textos dos e-mails de cobrança (Fase 6B, spec §5.5). Puro: recebe o contexto atual do hotel e o
 * `data` da notificação e devolve assunto, texto e HTML. Prazo e estado vêm de `status-text.ts`,
 * para o e-mail e a faixa do painel dizerem a mesma coisa.
 */
import type { BillingNotificationKind } from '@/generated/prisma/enums';
import { todayIn } from '@/lib/dates';
import { escapeHtml } from '@/server/email/escape';

import type { BillingNotificationData } from './notifications';
import { PLANS } from './plans';
import { formatBRL } from './price-format';
import { bannerFor, dueLabel, statusText } from './status-text';

export interface BillingEmailContext {
  hotelName: string;
  slug: string;
  appUrl: string;
  timezone: string;
  /** Cartão `AUTHORIZED` ou `PAUSED`: o atraso ganha a frase do cartão. */
  hasCard: boolean;
  replyTo?: string;
  data: BillingNotificationData;
}

export interface BillingEmail {
  subject: string;
  text: string;
  html: string;
}

const CARD_PHRASE =
  'A cobrança no cartão não passou. Atualize o cartão no Mercado Pago ou pague por Pix.';

const LATE_KINDS: ReadonlySet<BillingNotificationKind> = new Set([
  'PAST_DUE',
  'RESTRICTED',
  'SUSPENDED',
]);

/** DD/MM/AAAA no fuso do hotel. */
function fullDate(iso: string, tz: string): string {
  const [year, month, day] = todayIn(tz, new Date(iso)).split('-');
  return `${day}/${month}/${year}`;
}

function paidUntilOf(ctx: BillingEmailContext): Date | null {
  return ctx.data.paidUntil ? new Date(ctx.data.paidUntil) : null;
}

interface Content {
  subject: string;
  paragraphs: string[];
  button: string;
  path: string;
}

function contentFor(kind: BillingNotificationKind, ctx: BillingEmailContext): Content {
  const { hotelName, timezone: tz, data } = ctx;
  const paidUntil = paidUntilOf(ctx);
  const subscription = { button: 'Ver a assinatura', path: 'assinatura' };
  switch (kind) {
    case 'DUE_SOON': {
      const days = data.days ?? 7;
      return {
        subject: `Sua assinatura do Phzm Hotel vence em ${days} ${days === 1 ? 'dia' : 'dias'}`,
        paragraphs: [
          paidUntil
            ? `A assinatura de ${hotelName} vence em ${dueLabel(paidUntil, tz)}.`
            : `A assinatura de ${hotelName} vence em breve.`,
          'Pague por Pix na página Assinatura para continuar sem interrupção.',
        ],
        ...subscription,
      };
    }
    case 'PAST_DUE':
      return {
        subject: `Pagamento em atraso: ${hotelName}`,
        paragraphs: [
          paidUntil
            ? (bannerFor('PAST_DUE', paidUntil, tz) ?? '')
            : 'A assinatura venceu. Pague para não pausar as reservas novas.',
        ],
        ...subscription,
      };
    case 'RESTRICTED':
      return {
        subject: `Reservas novas bloqueadas: ${hotelName}`,
        paragraphs: [
          ...(paidUntil ? [`${statusText('RESTRICTED', paidUntil, tz)}.`] : []),
          'Reservas novas estão pausadas. Pague a assinatura para liberar.',
        ],
        ...subscription,
      };
    case 'SUSPENDED':
      return {
        subject: `Painel suspenso: ${hotelName}`,
        paragraphs: [
          'Assinatura suspensa: o painel está só para consulta. Pague para voltar a usar tudo.',
        ],
        ...subscription,
      };
    case 'PAYMENT_CONFIRMED': {
      const until = data.periodEnd ? fullDate(data.periodEnd, tz) : null;
      const plan = data.plan ? `, plano ${PLANS[data.plan].label}` : '';
      const amount = data.amount !== undefined ? ` de ${formatBRL(data.amount)}` : '';
      return {
        subject: `Pagamento confirmado: ${hotelName}${until ? ` até ${until}` : ''}`,
        paragraphs: [
          `Recebemos o pagamento${amount} da assinatura de ${hotelName}${plan}.`,
          ...(until ? [`A assinatura vale até ${until}.`] : []),
        ],
        ...subscription,
      };
    }
    case 'CARD_PAYMENT_FAILED':
      return {
        subject: 'A cobrança no cartão não passou',
        paragraphs: [
          `A cobrança no cartão da assinatura de ${hotelName} não passou.`,
          'O Mercado Pago tenta de novo nos próximos dias. Atualize o cartão no Mercado Pago ou pague por Pix.',
        ],
        ...subscription,
      };
    case 'CARD_CANCELLED':
      return {
        subject: 'A cobrança automática no cartão foi cancelada',
        paragraphs: [
          `A cobrança automática no cartão da assinatura de ${hotelName} foi cancelada.`,
          'Para continuar, pague por Pix ou ative o cartão de novo na página Assinatura.',
        ],
        ...subscription,
      };
    case 'TERMS_UPDATED': {
      const when = data.effectiveAt ? fullDate(data.effectiveAt, tz) : null;
      return {
        subject: `Os Termos de uso do Phzm Hotel vão mudar${when ? ` em ${when}` : ''}`,
        paragraphs: [
          `Os Termos de uso do Phzm Hotel vão mudar${when ? ` em ${when}` : ''}.`,
          'Leia a nova versão e aceite para continuar usando o painel.',
        ],
        button: 'Ler os termos novos',
        path: 'termos-atualizados',
      };
    }
  }
}

export function buildBillingEmail(
  kind: BillingNotificationKind,
  ctx: BillingEmailContext,
): BillingEmail {
  const content = contentFor(kind, ctx);
  const paragraphs = [
    ...content.paragraphs,
    ...(ctx.hasCard && LATE_KINDS.has(kind) ? [CARD_PHRASE] : []),
  ];
  const link = `${ctx.appUrl}/${ctx.slug}/${content.path}`;
  const footer = [
    `Você recebe este e-mail porque é Dono de ${ctx.hotelName} no Phzm Hotel.`,
    ...(ctx.replyTo ? [`Dúvidas? Responda este e-mail ou escreva para ${ctx.replyTo}.`] : []),
  ];

  const text = [...paragraphs, '', `${content.button}: ${link}`, '', ...footer].join('\n');
  const html = [
    ...paragraphs.map((p) => `<p>${escapeHtml(p)}</p>`),
    `<p><a href="${escapeHtml(link)}">${escapeHtml(content.button)}</a></p>`,
    `<p>Ou copie este endereço: ${escapeHtml(link)}</p>`,
    ...footer.map((p) => `<p style="color:#666;font-size:12px">${escapeHtml(p)}</p>`),
  ].join('\n');

  return { subject: content.subject, text, html };
}
