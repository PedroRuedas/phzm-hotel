/**
 * Frases das telas de reserva que o servidor (tradução de erros) e o cliente (cotação ao
 * vivo) mostram iguais. Sem dependência de servidor: pode ir para o cliente.
 */
import { formatBRL } from '@/lib/money';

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

/** Aviso do check-in quando algum hóspede a enviar não tem a ficha pronta para a FNRH. */
export const FNRH_CHECKIN_WARNING =
  'Ficha incompleta: o envio ao governo fica parado até completar';

/** "Ficha incompleta: faltam 3 dados" (1 → "falta 1 dado"). */
export function fichaIncompleteText(missing: number): string {
  return missing === 1
    ? 'Ficha incompleta: falta 1 dado'
    : `Ficha incompleta: faltam ${missing} dados`;
}

/** Depois de cancelar: o que aconteceu com o dinheiro do hóspede. */
export function cancelledMessage(result: {
  refundAmount: number;
  refund: 'none' | 'recorded' | 'submitted' | 'requested';
}): string {
  const amount = formatBRL(result.refundAmount);
  if (result.refund === 'recorded') {
    return `Reserva cancelada. Estorno de ${amount} registrado: lembre de devolver o valor ao hóspede.`;
  }
  if (result.refund === 'submitted') {
    return `Reserva cancelada. Acompanhe o estorno de ${amount} pelo Mercado Pago na ficha.`;
  }
  if (result.refund === 'requested') {
    return `Reserva cancelada e quartos liberados. O reembolso de ${amount} foi pedido e aguarda a aprovação do gerente ou do dono.`;
  }
  return 'Reserva cancelada.';
}

export const CHECKED_IN = 'Check-in feito. O hóspede está hospedado.';

/**
 * Depois do check-out: na saída antecipada, as noites seguintes voltaram a ser vendáveis (e,
 * sem cobrar, saíram do valor); com pendência, quanto ficou a receber.
 */
export function checkedOutMessage(result: {
  early: boolean;
  pending: number | null;
  removedAmount: number;
}): string {
  const parts = ['Check-out feito.'];
  if (result.early) {
    parts.push(
      result.removedAmount > 0
        ? `As noites seguintes ficaram livres no mapa e ${formatBRL(result.removedAmount)} saíram do valor da reserva.`
        : 'As noites seguintes ficaram livres no mapa; o valor da reserva não mudou.',
    );
  }
  if (result.pending !== null) {
    parts.push(`Ficou uma pendência de ${formatBRL(result.pending)} a receber.`);
  }
  parts.push('Os quartos foram para a limpeza.');
  return parts.join(' ');
}

/** Depois do no-show: o quarto foi liberado e o que foi pago fica com o hotel. */
export function noShowMessage(result: { retained: number }): string {
  return result.retained > 0
    ? `Não comparecimento marcado. Os quartos foram liberados e o que foi pago, ${formatBRL(result.retained)}, fica retido.`
    : 'Não comparecimento marcado. Os quartos foram liberados.';
}
