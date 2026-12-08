/** Textos da página pública (servidor e cliente): datas e pessoas como o hóspede lê. */

const DAY = new Intl.DateTimeFormat('pt-BR', {
  weekday: 'short',
  day: 'numeric',
  month: 'short',
  timeZone: 'UTC',
});

/** '2034-02-10' → "sex., 10 de fev." (data de estadia, sem fuso). */
export function stayDate(date: string): string {
  return DAY.format(new Date(`${date}T00:00:00Z`));
}

export function nightsLabel(nights: number): string {
  return nights === 1 ? '1 noite' : `${nights} noites`;
}

export function peopleLabel(adults: number, children: number): string {
  const a = adults === 1 ? '1 adulto' : `${adults} adultos`;
  if (children === 0) return a;
  return `${a} e ${children === 1 ? '1 criança' : `${children} crianças`}`;
}

/** Link do WhatsApp do hotel com uma mensagem pronta. */
export function whatsappLink(e164: string, text: string): string {
  return `https://wa.me/${e164.replace(/\D/g, '')}?text=${encodeURIComponent(text)}`;
}

/**
 * Hora do fim do prazo ("14:40") no fuso do hotel. Formatada com fuso explícito, sai igual
 * no servidor (UTC) e no navegador (qualquer fuso): sem diferença na hidratação.
 */
export function holdUntilLabel(iso: string, timezone: string): string {
  return new Intl.DateTimeFormat('pt-BR', {
    hour: '2-digit',
    minute: '2-digit',
    timeZone: timezone,
  }).format(new Date(iso));
}
