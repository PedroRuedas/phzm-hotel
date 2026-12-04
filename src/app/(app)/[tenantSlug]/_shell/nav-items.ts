import {
  BedDouble,
  CalendarDays,
  KeyRound,
  LayoutGrid,
  type LucideIcon,
  Settings2,
  Sunrise,
  Tags,
  UsersRound,
} from 'lucide-react';

import { type Action, type Role, can } from '@/server/auth/permissions';

export interface NavItem {
  key: string;
  label: string;
  /** Caminho relativo ao hotel ('' = /[tenantSlug]). */
  segment: string;
  icon: LucideIcon;
  /** Papel precisa desta permissão para ver o item; sem ela, todos veem. */
  action?: Action;
  /** false = fase futura: aparece desabilitado com "em breve". */
  available: boolean;
}

export const NAV_ITEMS: readonly NavItem[] = [
  { key: 'hoje', label: 'Hoje', segment: '', icon: Sunrise, available: true },
  {
    key: 'mapa',
    label: 'Mapa',
    segment: 'mapa',
    icon: LayoutGrid,
    action: 'frontdesk.operate',
    available: true,
  },
  {
    key: 'reservas',
    label: 'Reservas',
    segment: 'reservas',
    icon: CalendarDays,
    action: 'reservations.write',
    available: false,
  },
  {
    key: 'governanca',
    label: 'Governança',
    segment: 'governanca',
    icon: BedDouble,
    action: 'housekeeping.update',
    available: false,
  },
  { key: 'equipe', label: 'Equipe', segment: 'equipe', icon: UsersRound, available: true },
  {
    key: 'quartos',
    label: 'Quartos',
    segment: 'quartos',
    icon: KeyRound,
    action: 'settings.manage',
    available: true,
  },
  {
    key: 'tarifas',
    label: 'Tarifas',
    segment: 'tarifas',
    icon: Tags,
    action: 'settings.manage',
    available: true,
  },
  {
    key: 'configuracoes',
    label: 'Configurações',
    segment: 'configuracoes',
    icon: Settings2,
    action: 'settings.manage',
    available: false,
  },
];

/** Itens que o papel pode ver, na ordem do menu. */
export function navItemsFor(role: Role): NavItem[] {
  return NAV_ITEMS.filter((item) => !item.action || can(role, item.action));
}

/** A barra inferior do celular tem no máximo 5 itens (alvos de 44px+ em 360px). */
export const BOTTOM_BAR_LIMIT = 5;
