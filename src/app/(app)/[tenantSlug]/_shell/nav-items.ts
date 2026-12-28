import {
  BedDouble,
  CalendarDays,
  ChartColumn,
  CreditCard,
  FileCheck,
  KeyRound,
  LayoutGrid,
  Landmark,
  type LucideIcon,
  MessageSquareText,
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
    available: true,
  },
  {
    key: 'governanca',
    label: 'Governança',
    segment: 'governanca',
    icon: BedDouble,
    action: 'housekeeping.update',
    available: true,
  },
  {
    key: 'indicadores',
    label: 'Indicadores',
    segment: 'indicadores',
    icon: ChartColumn,
    action: 'finance.view',
    available: true,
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
    available: true,
  },
  {
    // Dono e gerente veem o status; conectar e desconectar é só do dono (payments.connect).
    key: 'pagamentos',
    label: 'Pagamentos',
    segment: 'configuracoes/pagamentos',
    icon: Landmark,
    action: 'settings.manage',
    available: true,
  },
  {
    // Lembrete de chegada, instruções e avaliação pós-estadia (Fase 5B §5.5.8).
    key: 'mensagens',
    label: 'Mensagens',
    segment: 'configuracoes/mensagens',
    icon: MessageSquareText,
    action: 'settings.manage',
    available: true,
  },
  {
    // Conexão com a FNRH Digital: envio da ficha ao governo (Fase 5B §5.3.1).
    key: 'fnrh',
    label: 'Ficha do governo',
    segment: 'configuracoes/fnrh',
    icon: FileCheck,
    action: 'settings.manage',
    available: true,
  },
  {
    // Todos veem o status; só o dono escolhe plano e paga (a página e as actions conferem).
    // A Limpeza fica de fora em `navItemsFor`, e a página recusa com 403.
    key: 'assinatura',
    label: 'Assinatura',
    segment: 'assinatura',
    icon: CreditCard,
    available: true,
  },
];

/**
 * Itens que o papel pode ver, na ordem do menu. A Limpeza vê só a Governança (a tela dela é
 * a única; as demais abas seguem recusando o papel no servidor).
 */
export function navItemsFor(role: Role): NavItem[] {
  if (role === 'housekeeping') return NAV_ITEMS.filter((item) => item.key === 'governanca');
  return NAV_ITEMS.filter((item) => !item.action || can(role, item.action));
}

/** A barra inferior do celular tem no máximo 5 alvos (44px+ em 360px), contando o "Mais". */
export const BOTTOM_BAR_LIMIT = 5;

/**
 * Reserva um lugar para "Mais", que contém o link da vitrine pública. A folha lista o
 * resto dos itens disponíveis e, depois, os "em breve".
 */
export function bottomBarFor(role: Role): { bar: NavItem[]; more: NavItem[] } {
  const items = navItemsFor(role);
  const available = items.filter((item) => item.available);
  const soon = items.filter((item) => !item.available);
  const slots = BOTTOM_BAR_LIMIT - 1;
  return { bar: available.slice(0, slots), more: [...available.slice(slots), ...soon] };
}
