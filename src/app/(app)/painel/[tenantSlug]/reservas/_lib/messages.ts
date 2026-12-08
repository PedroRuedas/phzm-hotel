/**
 * Frases das telas de reserva que o servidor (tradução de erros) e o cliente (cotação ao
 * vivo) mostram iguais. Sem dependência de servidor: pode ir para o cliente.
 */
export const ROOM_TAKEN = 'Esse quarto já está ocupado nessas datas.';
export const TYPE_FULL = 'Nenhum quarto deste tipo livre nessas datas.';
export const SAME_RESERVATION = 'Esse quarto já está em outra estadia desta reserva nessas datas.';
export const QUOTE_FAILED = 'Não foi possível calcular o preço agora. Tente de novo.';
export const DATES_ORDER = 'A data de saída deve ser posterior à de entrada.';

export function minStayMessage(nights: number): string {
  return `Estadia mínima de ${nights} noites nessas datas.`;
}

export function capacityMessage(max: number): string {
  return max === 1
    ? 'Este tipo de quarto acomoda no máximo 1 pessoa.'
    : `Este tipo de quarto acomoda no máximo ${max} pessoas (adultos e crianças).`;
}

export function nightsLabel(n: number): string {
  return n === 1 ? '1 noite' : `${n} noites`;
}
