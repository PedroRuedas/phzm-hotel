import type { MessageChannel } from '@/generated/prisma/enums';

/** Textos do "Enviar ao hóspede" dos cartões da ficha (pré-check-in e link de pagamento). */
const NAMES: Record<MessageChannel, string> = { WHATSAPP: 'WhatsApp', EMAIL: 'e-mail' };

/** `['WHATSAPP', 'EMAIL']` → "WhatsApp e e-mail". */
export function channelsText(channels: readonly MessageChannel[]): string {
  return channels.map((c) => NAMES[c]).join(' e ');
}

/** Retorno do envio: por onde vai, ou que o mesmo link já estava na fila. */
export function sentText(queued: readonly MessageChannel[]): string {
  return queued.length > 0
    ? `Enviando ao hóspede por ${channelsText(queued)}.`
    : 'Este link já está na fila de envio ao hóspede.';
}
