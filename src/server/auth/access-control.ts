import { createAccessControl } from 'better-auth/plugins/access';
import {
  adminAc,
  defaultStatements,
  memberAc,
  ownerAc,
} from 'better-auth/plugins/organization/access';

/**
 * Papéis do Better Auth. A autorização da aplicação continua em `can()`
 * (permissions.ts); estes papéis só precisam existir e nomear o criador `owner`.
 */
export const ac = createAccessControl(defaultStatements);

export const organizationRoles = {
  owner: ac.newRole(ownerAc.statements),
  manager: ac.newRole(adminAc.statements),
  front_desk: ac.newRole(memberAc.statements),
  housekeeping: ac.newRole(memberAc.statements),
};
