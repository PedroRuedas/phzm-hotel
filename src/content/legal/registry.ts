import type { ComponentType } from 'react';

import { REAL_TERMS_VERSIONS, findTermsVersion } from '@/modules/billing/terms';

import Privacidade20261218 from './privacidade/2026-12-18';
import Privacidade20261222 from './privacidade/2026-12-22';
import Termos20261218 from './termos/2026-12-18';
import Termos20261222 from './termos/2026-12-22';

export type LegalKind = 'termos' | 'privacidade';

/** O corpo de cada texto por versão real. Toda entrada de `REAL_TERMS_VERSIONS` tem os dois. */
const COMPONENTS: Record<LegalKind, Record<string, ComponentType>> = {
  termos: {
    '2026-12-18': Termos20261218,
    '2026-12-22': Termos20261222,
  },
  privacidade: {
    '2026-12-18': Privacidade20261218,
    '2026-12-22': Privacidade20261222,
  },
};

/**
 * O componente do texto na versão dada, ou `null` se a versão é desconhecida. A versão `e2e` (só
 * no E2E) reusa os textos da versão real mais nova.
 */
export function legalComponent(kind: LegalKind, version: string): ComponentType | null {
  if (findTermsVersion(version) === null) return null;
  const key =
    version === 'e2e' ? REAL_TERMS_VERSIONS[REAL_TERMS_VERSIONS.length - 1]!.version : version;
  return Object.hasOwn(COMPONENTS[kind], key) ? COMPONENTS[kind][key]! : null;
}
