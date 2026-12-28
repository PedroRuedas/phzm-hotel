/**
 * E-mails dos avisos da reserva (spec 5B §5.5.4), enviados pelo mesmo outbox com
 * `channel = EMAIL`. O texto é o mesmo do template do WhatsApp (`previewText`), com a marca do
 * hotel (nome e cor), o link do botão quando há e "Falar com a pousada" quando o hotel tem
 * `whatsappContact`. O remetente é o `EMAIL_FROM` do Phzm; o nome do hotel vai no assunto.
 *
 * Sem destinatário nem chave de idempotência: quem envia (`messages.send`) relê o e-mail do
 * hóspede na hora e usa o id da linha do `message_log` como `idempotencyKey`.
 */
import {
  buttonUrl,
  previewText,
  TEMPLATES,
  type TemplateButton,
  type TemplateName,
} from './templates';

import type { EmailMessage } from '@/server/email/email';

export type MessageEmail = Omit<EmailMessage, 'to' | 'idempotencyKey'>;

export type MessageEmailBrand = {
  hotelName: string;
  /** Cor da marca em hex (`#0f766e`); outra coisa vira a cor padrão. */
  color: string;
  /** E.164 do WhatsApp do hotel, ou null. */
  whatsappContact: string | null;
};

const DEFAULT_COLOR = '#0f172a';

function escapeHtml(value: string): string {
  return value
    .replaceAll('&', '&amp;')
    .replaceAll('<', '&lt;')
    .replaceAll('>', '&gt;')
    .replaceAll('"', '&quot;')
    .replaceAll("'", '&#39;');
}

function safeColor(color: string): string {
  return /^#(?:[0-9a-f]{3}|[0-9a-f]{6})$/i.test(color) ? color : DEFAULT_COLOR;
}

function subjectFor(name: TemplateName, params: Record<string, string>, hotel: string): string {
  const code = (params.codigo ?? '').trim();
  switch (name) {
    case 'reserva_confirmada':
    case 'reserva_confirmada_sem_contato':
      return code ? `Reserva ${code} confirmada em ${hotel}` : `Reserva confirmada em ${hotel}`;
    case 'lembrete_checkin':
    case 'lembrete_checkin_sem_contato':
      return `Sua chegada em ${hotel}`;
    case 'pre_checkin':
      return `Ficha de hóspede de ${hotel}`;
    case 'link_pagamento':
      return code ? `Sinal da reserva ${code} em ${hotel}` : `Sinal da reserva em ${hotel}`;
    case 'pos_estadia_avaliacao':
      return `Obrigado pela estadia em ${hotel}`;
  }
}

/** Texto do botão no e-mail. O `wa.me` não entra: vira o "Falar com a pousada" de baixo. */
const BUTTON_LABEL: Record<Exclude<TemplateButton, 'wa_me'>, string> = {
  precheckin: 'Preencher ficha',
  payment: 'Pagar o sinal',
  review: 'Avaliar a estadia',
};

export function buildMessageEmail(
  name: TemplateName,
  params: Record<string, string>,
  brand: MessageEmailBrand,
): MessageEmail {
  const hotel = brand.hotelName.trim();
  const color = safeColor(brand.color);
  const body = previewText(name, params);
  const button = TEMPLATES[name].button;
  const action =
    button && button !== 'wa_me'
      ? (() => {
          const url = buttonUrl(name, params);
          return url ? { label: BUTTON_LABEL[button], url } : null;
        })()
      : null;
  const contactDigits = brand.whatsappContact?.replace(/\D/g, '') ?? '';
  const contactUrl = contactDigits ? `https://wa.me/${contactDigits}` : null;

  const text = [
    body,
    ...(action ? ['', `${action.label}: ${action.url}`] : []),
    ...(contactUrl ? ['', `Falar com a pousada: ${contactUrl}`] : []),
    '',
    hotel,
  ].join('\n');

  const html = [
    `<div style="font-family:Arial,Helvetica,sans-serif;font-size:16px;line-height:1.5;color:#0f172a;max-width:560px">`,
    `<p style="margin:0 0 16px;font-size:18px;font-weight:bold;color:${color}">${escapeHtml(hotel)}</p>`,
    `<p style="margin:0 0 16px">${escapeHtml(body)}</p>`,
    ...(action
      ? [
          `<p style="margin:0 0 16px"><a href="${escapeHtml(action.url)}" style="display:inline-block;padding:12px 20px;background:${color};color:#ffffff;text-decoration:none;border-radius:6px">${escapeHtml(action.label)}</a></p>`,
          `<p style="margin:0 0 16px;font-size:14px">Ou copie este endereço: ${escapeHtml(action.url)}</p>`,
        ]
      : []),
    ...(contactUrl
      ? [
          `<p style="margin:0 0 16px"><a href="${contactUrl}" style="color:${color}">Falar com a pousada</a></p>`,
        ]
      : []),
    `</div>`,
  ].join('\n');

  return { subject: subjectFor(name, params, hotel), html, text };
}
