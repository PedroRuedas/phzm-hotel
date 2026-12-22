export const ROLES = ['owner', 'manager', 'front_desk', 'housekeeping'] as const;
export type Role = (typeof ROLES)[number];

export const ACTIONS = [
  'billing.manage',
  'members.manage',
  'members.manage_owner',
  'settings.manage',
  'finance.view',
  'reservations.write',
  'refunds.approve',
  'refunds.request',
  'guests.view_documents',
  'frontdesk.operate',
  'housekeeping.update',
  'guests.export_delete',
  'payments.connect',
  'terms.accept',
] as const;
export type Action = (typeof ACTIONS)[number];

export const PERMISSIONS: Record<Action, readonly Role[]> = {
  'billing.manage': ['owner'],
  'members.manage': ['owner', 'manager'],
  'members.manage_owner': ['owner'],
  'settings.manage': ['owner', 'manager'],
  'finance.view': ['owner', 'manager'],
  'reservations.write': ['owner', 'manager', 'front_desk'],
  'refunds.approve': ['owner', 'manager'],
  'refunds.request': ['owner', 'manager', 'front_desk'],
  'guests.view_documents': ['owner', 'manager', 'front_desk'],
  'frontdesk.operate': ['owner', 'manager', 'front_desk'],
  'housekeeping.update': ['owner', 'manager', 'front_desk', 'housekeeping'],
  'guests.export_delete': ['owner', 'manager'],
  'payments.connect': ['owner'],
  // O contrato é com o hotel: só o Dono aceita os termos novos (spec §5.8).
  'terms.accept': ['owner'],
};

export function can(role: Role, action: Action): boolean {
  return PERMISSIONS[action].includes(role);
}
