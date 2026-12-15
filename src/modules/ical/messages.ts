/**
 * Textos em pt-BR dos códigos de erro dos calendários (`IcalFeed.lastError` e o resultado da
 * sincronização). Puro: serve à tela do quarto e às actions.
 */
import type { IcalChannel } from '@/generated/prisma/enums';

const KNOWN: Record<string, string> = {
  INVALID_URL: 'O link não é válido. Cole o endereço completo, começando com https://.',
  BLOCKED_HOST: 'Esse endereço não é permitido: ele aponta para uma rede interna.',
  TIMEOUT: 'O canal demorou demais para responder.',
  TOO_LARGE: 'O calendário passou do limite de 2 MB.',
  TOO_MANY_REDIRECTS: 'O link redireciona vezes demais.',
  NETWORK: 'Não conseguimos conectar ao canal.',
  NOT_ICAL: 'O link não devolveu um calendário iCal. Confira se copiou o link de exportação.',
  TOO_MANY_EVENTS: 'O calendário tem mais de 2.000 eventos.',
};

/** Mensagem do código de erro; HTTP_404 vira "O canal respondeu com erro 404…". */
export function icalErrorMessage(code: string): string {
  const known = KNOWN[code];
  if (known) return known;
  const http = /^HTTP_(\d{3})$/.exec(code);
  if (http) return `O canal respondeu com erro ${http[1]}. Confira se o link ainda vale.`;
  return 'A sincronização falhou. Tente de novo em alguns minutos.';
}

export const CHANNEL_NAME: Record<IcalChannel, string> = {
  BOOKING: 'Booking',
  AIRBNB: 'Airbnb',
  OTHER: 'Outro canal',
};

/** Destino do link de exportação: "para o Booking", "para o Airbnb", "para outros canais". */
export const EXPORT_TARGET: Record<IcalChannel, string> = {
  BOOKING: 'para o Booking',
  AIRBNB: 'para o Airbnb',
  OTHER: 'para outros canais',
};
