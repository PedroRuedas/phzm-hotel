/**
 * Por quais canais um aviso pode sair (spec 5B §5.5.2 e §5.5.4). Pura: quem chama
 * (`enqueueGuestMessage` ao enfileirar e `messages.send` ao enviar) lê do banco a autorização,
 * a supressão do número, a anonimização e a suspensão do hotel.
 *
 * - WhatsApp só com tudo isto: WhatsApp configurado, telefone, autorização sem saída posterior
 *   (`OPTED_IN`), número fora da supressão, hóspede não anonimizado e hotel não suspenso (o
 *   WhatsApp custa por mensagem).
 * - E-mail com e-mail e hóspede não anonimizado (aviso da própria reserva, execução do contrato:
 *   não exige a autorização do WhatsApp nem para no hotel suspenso), em todo template menos
 *   `pos_estadia_avaliacao` 🟡 (a avaliação vai só pelo WhatsApp autorizado).
 */
import type { TemplateName } from './templates';

import type { MessageChannel } from '@/generated/prisma/enums';
import type { WhatsappOptInState } from '@/modules/messages/consent';

export type EligibilityInput = {
  whatsappConfigured: boolean;
  phone: string | null;
  email: string | null;
  optIn: WhatsappOptInState;
  suppressed: boolean;
  anonymized: boolean;
  suspended: boolean;
  template: TemplateName;
};

const WHATSAPP_ONLY: ReadonlySet<TemplateName> = new Set(['pos_estadia_avaliacao']);

/** Canais elegíveis, WhatsApp antes do e-mail. */
export function eligibleChannels(i: EligibilityInput): MessageChannel[] {
  if (i.anonymized) return [];
  const channels: MessageChannel[] = [];
  if (i.whatsappConfigured && i.phone && i.optIn === 'OPTED_IN' && !i.suppressed && !i.suspended) {
    channels.push('WHATSAPP');
  }
  if (i.email && !WHATSAPP_ONLY.has(i.template)) channels.push('EMAIL');
  return channels;
}
