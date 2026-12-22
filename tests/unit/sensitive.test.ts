import { describe, expect, it } from 'vitest';

import { buildFnrhDomains } from '@/modules/guests/fnrh-domains';
import { STALE_OPTION } from '@/modules/guests/ficha-rules';
import {
  DISABILITY_TYPE_FORBIDDEN,
  DISABILITY_TYPE_REQUIRED,
  SENSITIVE_CONSENT_TEXT,
  SENSITIVE_CONSENT_VERSION,
  SENSITIVE_FIELDS,
  sensitiveSchemaFor,
} from '@/modules/guests/sensitive';

const rows = [
  ...['AMARELA', 'BRANCA', 'INDIGENA', 'PARDA', 'PRETA', 'NAOINFORMAR'].map((code) => ({
    domain: 'pessoas/racas',
    code,
    label: code,
    active: true,
  })),
  ...['SIM', 'NAO', 'NAOINFORMAR'].map((code) => ({
    domain: 'pessoas/opcao_deficiencia',
    code,
    label: code,
    active: true,
  })),
  ...['FISICA', 'AUDITIVA_SURDEZ', 'VISUAL', 'INTELECTUAL', 'MULTIPLA'].map((code) => ({
    domain: 'pessoas/tipos_deficiencia',
    code,
    label: code,
    active: true,
  })),
  { domain: 'pessoas/racas', code: 'ANTIGA', label: 'Antiga', active: false },
];

const schema = sensitiveSchemaFor(buildFnrhDomains(rows));

function issues(input: unknown): Record<string, string> {
  const result = schema.safeParse(input);
  if (result.success) return {};
  return Object.fromEntries(result.error.issues.map((i) => [String(i.path[0]), i.message]));
}

describe('sensitiveSchemaFor', () => {
  it('a versão e o texto do consentimento são os da spec', () => {
    expect(SENSITIVE_CONSENT_VERSION).toBe('2026-12-22');
    expect(SENSITIVE_CONSENT_TEXT).toBe(
      'Quero informar raça e deficiência para a ficha do governo. É opcional. Só a recepção vê, e cada acesso fica registrado.',
    );
    expect(SENSITIVE_FIELDS).toEqual(['race', 'disability', 'disabilityType']);
  });

  it('tudo em branco vira null (nada informado)', () => {
    expect(schema.parse({})).toEqual({ race: null, disability: null, disabilityType: null });
    expect(schema.parse({ race: '  ', disability: '', disabilityType: null })).toEqual({
      race: null,
      disability: null,
      disabilityType: null,
    });
  });

  it('aceita os códigos oficiais; SIM com o tipo', () => {
    expect(schema.parse({ race: 'PARDA', disability: 'SIM', disabilityType: 'VISUAL' })).toEqual({
      race: 'PARDA',
      disability: 'SIM',
      disabilityType: 'VISUAL',
    });
    expect(schema.parse({ disability: 'NAO' })).toEqual({
      race: null,
      disability: 'NAO',
      disabilityType: null,
    });
  });

  it('SIM sem o tipo é recusado; NAO com tipo também', () => {
    expect(issues({ disability: 'SIM' })).toEqual({ disabilityType: DISABILITY_TYPE_REQUIRED });
    expect(issues({ disability: 'NAO', disabilityType: 'FISICA' })).toEqual({
      disabilityType: DISABILITY_TYPE_FORBIDDEN,
    });
    expect(issues({ disabilityType: 'FISICA' })).toEqual({
      disabilityType: DISABILITY_TYPE_FORBIDDEN,
    });
  });

  it('código fora da lista ou desativado pelo governo é recusado', () => {
    expect(issues({ race: 'AZUL' })).toEqual({ race: 'Escolha uma opção da lista.' });
    expect(issues({ race: 'ANTIGA' })).toEqual({ race: STALE_OPTION });
    expect(issues({ disability: 'TALVEZ' })).toEqual({ disability: 'Escolha uma opção da lista.' });
  });
});
