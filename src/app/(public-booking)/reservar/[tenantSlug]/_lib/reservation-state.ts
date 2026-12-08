import { BadgeCheck, BedDouble, CircleX, Clock3, DoorOpen, TimerOff, UserX } from 'lucide-react';

import type { ReservationStatus } from '@/generated/prisma/enums';

export type Tone = 'pending' | 'ok' | 'ended';

export interface ReservationState {
  title: string;
  lead: string;
  /** Texto do selo: o status nunca é indicado só pela cor. */
  badge: string;
  tone: Tone;
  Icon: typeof BadgeCheck;
}

/** Título, texto e selo da página da reserva do hóspede, um por status. */
export function reservationState(status: ReservationStatus): ReservationState {
  switch (status) {
    case 'PENDING':
      return {
        title: 'Pague o sinal por Pix',
        lead: 'Seus quartos estão separados. Pague o sinal para garantir a reserva; a recepção confere o Pix e confirma.',
        badge: 'Aguardando o sinal',
        tone: 'pending',
        Icon: Clock3,
      };
    case 'CONFIRMED':
      return {
        title: 'Reserva confirmada',
        lead: 'O hotel recebeu o seu sinal. Guarde este link: ele é o comprovante da reserva.',
        badge: 'Confirmada',
        tone: 'ok',
        Icon: BadgeCheck,
      };
    case 'CHECKED_IN':
      return {
        title: 'Boa estadia',
        lead: 'Seu check-in foi feito. Qualquer coisa durante a estadia, fale com a recepção.',
        badge: 'Hospedado',
        tone: 'ok',
        Icon: BedDouble,
      };
    case 'CHECKED_OUT':
      return {
        title: 'Estadia concluída',
        lead: 'Seu check-out foi feito. Obrigado pela visita e volte sempre.',
        badge: 'Concluída',
        tone: 'ended',
        Icon: DoorOpen,
      };
    case 'EXPIRED':
      return {
        title: 'O prazo acabou',
        lead: 'O sinal não foi confirmado a tempo e os quartos foram liberados. Se você já pagou, fale com o hotel e envie o comprovante.',
        badge: 'Encerrada',
        tone: 'ended',
        Icon: TimerOff,
      };
    case 'CANCELLED':
      return {
        title: 'Reserva cancelada',
        lead: 'Esta reserva foi cancelada. Para qualquer dúvida, fale com o hotel.',
        badge: 'Cancelada',
        tone: 'ended',
        Icon: CircleX,
      };
    case 'NO_SHOW':
      return {
        title: 'Não comparecimento',
        lead: 'O hóspede não fez o check-in na data da reserva. Pela política de cancelamento, o sinal fica com o hotel. Para qualquer dúvida, fale com o hotel.',
        badge: 'Não comparecimento',
        tone: 'ended',
        Icon: UserX,
      };
  }
}

/** Cor do selo por tom (o texto vem de `reservationState`). */
export const TONE_CLASS: Record<Tone, string> = {
  pending: 'bg-warning-soft text-foreground',
  ok: 'bg-success-soft text-success',
  ended: 'bg-muted text-muted-foreground',
};
