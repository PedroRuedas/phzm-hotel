import { describe, expect, it } from 'vitest';
import { ACTIONS, ROLES, can, type Action, type Role } from '@/server/auth/permissions';

const ALL: Role[] = ['owner', 'manager', 'front_desk', 'housekeeping'];

// Independent literal copy of the spec §10 matrix (do not derive from PERMISSIONS).
const MATRIX: ReadonlyArray<readonly [Action, Role[]]> = [
  ['billing.manage', ['owner']],
  ['members.manage', ['owner', 'manager']],
  ['members.manage_owner', ['owner']],
  ['settings.manage', ['owner', 'manager']],
  ['finance.view', ['owner', 'manager']],
  ['reservations.write', ['owner', 'manager', 'front_desk']],
  ['refunds.approve', ['owner', 'manager']],
  ['refunds.request', ['owner', 'manager', 'front_desk']],
  ['guests.view_documents', ['owner', 'manager', 'front_desk']],
  ['frontdesk.operate', ['owner', 'manager', 'front_desk']],
  ['housekeeping.update', ['owner', 'manager', 'front_desk', 'housekeeping']],
  ['guests.export_delete', ['owner', 'manager']],
  ['payments.connect', ['owner']],
  ['terms.accept', ['owner']],
];

const CASES = MATRIX.flatMap(([action, allowed]) =>
  ALL.map((role) => [role, action, allowed.includes(role)] as const),
);

describe('permissions matrix', () => {
  it('has 56 cases', () => {
    expect(CASES).toHaveLength(56);
  });

  it('ROLES lists exactly the 4 roles', () => {
    expect([...ROLES].sort()).toEqual([...ALL].sort());
  });

  it('ACTIONS lists exactly the 14 expected actions', () => {
    expect([...ACTIONS].sort()).toEqual(MATRIX.map(([a]) => a).sort());
  });

  it.each(CASES)('can(%s, %s) === %s', (role, action, expected) => {
    expect(can(role, action)).toBe(expected);
  });
});
