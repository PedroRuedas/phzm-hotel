/**
 * Rótulos, ícones e cores das barras do mapa. Status nunca só por cor: todo status tem
 * texto e ícone, e o nome acessível da barra diz hóspede, código, quarto, datas, status e
 * saldo.
 */
import {
  Building2,
  CalendarSync,
  CircleCheck,
  ConciergeBell,
  Globe,
  Hourglass,
  House,
  KeyRound,
  Link2,
  LogOut,
  type LucideIcon,
  MessageCircle,
  UserX,
  Wrench,
} from 'lucide-react';

import type { BlockKind, ReservationChannel, ReservationStatus } from '@/generated/prisma/enums';
import { weekday, type LocalDate } from '@/lib/dates';
import { formatBRL } from '@/lib/money';
import type { MapBar } from '@/modules/reservations/map-view';

interface Tone {
  label: string;
  icon: LucideIcon;
  /** Fundo + texto da barra (tokens do design system; terracota fica para ações). */
  className: string;
}

export const STATUS: Record<ReservationStatus, Tone> = {
  PENDING: {
    label: 'Aguardando sinal',
    icon: Hourglass,
    className: 'bg-warning-soft text-foreground border-warning',
  },
  CONFIRMED: {
    label: 'Confirmada',
    icon: CircleCheck,
    className: 'bg-success-soft text-foreground border-success/60',
  },
  CHECKED_IN: {
    label: 'Hospedada',
    icon: KeyRound,
    className: 'bg-accent text-accent-foreground border-success',
  },
  CHECKED_OUT: {
    label: 'Encerrada',
    icon: LogOut,
    className: 'bg-secondary text-muted-foreground border-border',
  },
  NO_SHOW: {
    label: 'Não compareceu',
    icon: UserX,
    className: 'bg-secondary text-muted-foreground border-border',
  },
  CANCELLED: {
    label: 'Cancelada',
    icon: UserX,
    className: 'bg-secondary text-muted-foreground border-border',
  },
  EXPIRED: {
    label: 'Expirada',
    icon: Hourglass,
    className: 'bg-secondary text-muted-foreground border-border',
  },
};

export const CHANNEL: Record<ReservationChannel, { label: string; icon: LucideIcon }> = {
  DIRECT: { label: 'Site', icon: Globe },
  DESK: { label: 'Balcão', icon: ConciergeBell },
  WHATSAPP: { label: 'WhatsApp', icon: MessageCircle },
  BOOKING: { label: 'Booking', icon: Building2 },
  AIRBNB: { label: 'Airbnb', icon: House },
  OTHER: { label: 'Outro canal', icon: Link2 },
};

export const BLOCK: Record<BlockKind, { label: string; icon: LucideIcon }> = {
  MAINTENANCE: { label: 'Bloqueio de manutenção', icon: Wrench },
  EXTERNAL: { label: 'Calendário externo', icon: CalendarSync },
};

const WEEKDAYS = ['dom', 'seg', 'ter', 'qua', 'qui', 'sex', 'sáb'] as const;

/** "07/12". */
export function shortDate(d: LocalDate): string {
  return `${d.slice(8, 10)}/${d.slice(5, 7)}`;
}

export function weekdayShort(d: LocalDate): string {
  return WEEKDAYS[weekday(d)]!;
}

/** "sex, 07/12". */
export function dayLabel(d: LocalDate): string {
  return `${weekdayShort(d)}, ${shortDate(d)}`;
}

/** Reservas que acabaram sem estadia: não há nada a receber do hóspede. */
const NOTHING_OWED: readonly ReservationStatus[] = ['CANCELLED', 'EXPIRED'];

export function nothingOwed(status: ReservationStatus): boolean {
  return NOTHING_OWED.includes(status);
}

/**
 * Quanto ainda falta receber (centavos, nunca negativo). Cancelada ou expirada: 0, mesmo
 * com `total − pago` positivo (o total era de uma estadia que não vai acontecer).
 */
export function owedFor(status: ReservationStatus, balance: number): number {
  return nothingOwed(status) ? 0 : Math.max(balance, 0);
}

export function balanceLabel(balance: number): string {
  return balance > 0 ? `saldo ${formatBRL(balance)}` : 'pago';
}

/** Nome acessível (e dica) da barra: tudo o que a cor e a posição dizem, em texto. */
export function barName(bar: MapBar, roomName: string): string {
  const dates = `${shortDate(bar.startDate)} a ${shortDate(bar.endDate)}`;
  const r = bar.reservation;
  if (r) {
    return [
      r.guestName,
      `reserva ${r.code}`,
      `Quarto ${roomName}`,
      dates,
      STATUS[r.status].label,
      CHANNEL[r.channel].label,
      balanceLabel(r.balance),
    ].join(', ');
  }
  const kind = bar.block?.kind ?? 'MAINTENANCE';
  return [BLOCK[kind].label, `Quarto ${roomName}`, dates, bar.block?.reason]
    .filter(Boolean)
    .join(', ');
}
