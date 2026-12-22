import { describe, expect, it } from 'vitest';

import type { LocalDate } from '@/lib/dates';
import {
  FNRH_DOMAIN_NAMES,
  FNRH_DOMAINS_VERSION,
  buildFnrhDomains,
  documentTypeOptions,
  type FnrhDomainName,
  type FnrhDomains,
} from '@/modules/guests/fnrh-domains';
import {
  GOV_DOCUMENT_REQUIRED,
  STALE_OPTION,
  completeFichaSchemaFor,
  fichaSchemaFor,
  fichaStatus,
  fnrhReady,
  type FichaGuest,
  type FichaReservation,
} from '@/modules/guests/ficha-rules';
import { guardianDocumentFor } from '@/modules/guests/guardian-document';

const CHECK_IN = '2030-03-10' as LocalDate;

/** A tabela do §5.4.1 (manual v2.1), como a migração semeia: label = código. */
const SEED: Record<FnrhDomainName, string[]> = {
  'pessoas/generos': ['HOMEM', 'MULHER', 'OUTRO', 'NAOINFORMADO'],
  'fnrh/motivos_viagem': [
    'COMPRAS',
    'CONGRESSO_FEIRA',
    'ESTUDOS_CURSOS',
    'LAZER_FERIAS',
    'NEGOCIOS',
    'PARENTES_AMIGOS',
    'RELIGIAO',
    'SAUDE',
  ],
  'fnrh/meios_transporte': [
    'ONIBUS',
    'AUTOMOVEL',
    'AVIAO',
    'MOTO',
    'NAVIO_BARCO',
    'PE',
    'TREM',
    'BICICLETA',
  ],
  'pessoas/tipos_documento': ['CPF', 'PASSAPORTE'],
  'pessoas/racas': ['AMARELA', 'BRANCA', 'INDIGENA', 'PARDA', 'PRETA', 'NAOINFORMAR'],
  'pessoas/opcao_deficiencia': ['SIM', 'NAO', 'NAOINFORMAR'],
  'pessoas/tipos_deficiencia': ['FISICA', 'AUDITIVA_SURDEZ', 'VISUAL', 'INTELECTUAL', 'MULTIPLA'],
  'hospedes/situacoes': [
    'PRECHECKIN_NAOVINCULADO',
    'PRECHECKIN_PENDENTE',
    'PRECHECKIN_REALIZADO',
    'CHECKIN_REALIZADO',
    'CHECKOUT_REALIZADO',
    'NOSHOW',
    'CANCELADO',
  ],
  'reservas/situacoes': ['CRIADA', 'EM_ANDAMENTO', 'CONCLUIDA', 'NOSHOW', 'CANCELADA'],
};

function domainsWith(inactive: Array<[FnrhDomainName, string]> = []): FnrhDomains {
  const rows = FNRH_DOMAIN_NAMES.flatMap((domain) =>
    SEED[domain].map((code) => ({
      domain,
      code,
      label: code,
      active: !inactive.some(([d, c]) => d === domain && c === code),
    })),
  );
  return buildFnrhDomains(rows);
}

const domains = domainsWith();

/** Hóspede brasileiro, maior, morando no Brasil, com tudo preenchido (códigos oficiais). */
function brazilian(overrides: Partial<FichaGuest> = {}): FichaGuest {
  return {
    name: 'Ana Souza',
    phone: '+5511987654321',
    email: null,
    nationalityCountry: 'BR',
    residenceCountry: 'BR',
    gender: 'MULHER',
    birthDate: new Date('1990-05-20T00:00:00Z'),
    cpfEnc: 'selado',
    documentType: null,
    documentNumberEnc: null,
    zipCode: '01310100',
    street: 'Avenida Paulista',
    number: '1000',
    district: 'Bela Vista',
    cityCode: '3550308',
    guardianDocumentEnc: null,
    ...overrides,
  };
}

/** Estrangeiro, maior, morando fora, sem CPF. */
function foreigner(overrides: Partial<FichaGuest> = {}): FichaGuest {
  return brazilian({
    nationalityCountry: 'AR',
    residenceCountry: 'AR',
    cpfEnc: null,
    documentType: 'PASSAPORTE',
    documentNumberEnc: 'selado',
    zipCode: null,
    street: null,
    number: null,
    district: null,
    cityCode: null,
    ...overrides,
  });
}

const trip: FichaReservation = { travelReason: 'LAZER_FERIAS', transportMode: 'AVIAO' };

describe('domínios da FNRH', () => {
  it('versão do manual, rótulos em pt-BR e ordem do mapa local', () => {
    expect(FNRH_DOMAINS_VERSION).toBe('2026-03-09');
    expect(domains['pessoas/generos'].map((o) => [o.code, o.label])).toEqual([
      ['MULHER', 'Mulher'],
      ['HOMEM', 'Homem'],
      ['OUTRO', 'Outro'],
      ['NAOINFORMADO', 'Prefere não informar'],
    ]);
    for (const name of FNRH_DOMAIN_NAMES) {
      expect(domains[name].length).toBe(SEED[name].length);
      for (const o of domains[name]) expect(o.active).toBe(true);
    }
  });

  it('código novo do governo sem rótulo local usa o do governo, no fim', () => {
    const d = buildFnrhDomains([
      { domain: 'pessoas/generos', code: 'NOVO', label: 'Novo gênero', active: true },
      { domain: 'pessoas/generos', code: 'HOMEM', label: 'HOMEM', active: true },
      { domain: 'desconhecido/x', code: 'A', label: 'A', active: true },
    ]);
    expect(d['pessoas/generos']).toEqual([
      { code: 'HOMEM', label: 'Homem', active: true },
      { code: 'NOVO', label: 'Novo gênero', active: true },
    ]);
  });

  it('tipos de documento: passaporte do governo mais os locais, sem o CPF', () => {
    expect(documentTypeOptions(domains).map((o) => o.code)).toEqual([
      'PASSAPORTE',
      'RG',
      'CNH',
      'RNM',
      'DNI',
      'CERTIDAO_NASCIMENTO',
    ]);
  });
});

describe('fichaStatus', () => {
  it('brasileiro com tudo preenchido: completa', () => {
    expect(fichaStatus(brazilian(), trip, CHECK_IN, domains)).toEqual({
      complete: true,
      missing: [],
      stale: [],
    });
  });

  it('gênero antigo (FEMININO): falta "Gênero" e o campo aparece como desatualizado', () => {
    const status = fichaStatus(brazilian({ gender: 'FEMININO' }), trip, CHECK_IN, domains);
    expect(status.missing).toEqual(['Gênero']);
    expect(status.stale).toEqual(['gender']);
    expect(fichaStatus(brazilian({ gender: 'MULHER' }), trip, CHECK_IN, domains).complete).toBe(
      true,
    );
  });

  it('motivo da viagem que o governo desativou conta como faltante', () => {
    const d = domainsWith([['fnrh/motivos_viagem', 'LAZER_FERIAS']]);
    const status = fichaStatus(brazilian(), trip, CHECK_IN, d);
    expect(status.missing).toEqual(['Motivo da viagem']);
    expect(status.stale).toEqual(['travelReason']);
  });

  it('ficha vazia (só o nome da reserva): lista o que falta em pt-BR', () => {
    const empty: FichaGuest = {
      name: 'Ana Souza',
      phone: null,
      email: null,
      nationalityCountry: null,
      residenceCountry: null,
      gender: null,
      birthDate: null,
      cpfEnc: null,
      documentType: null,
      documentNumberEnc: null,
      zipCode: null,
      street: null,
      number: null,
      district: null,
      cityCode: null,
      guardianDocumentEnc: null,
    };
    const status = fichaStatus(
      empty,
      { travelReason: null, transportMode: null },
      CHECK_IN,
      domains,
    );
    expect(status.complete).toBe(false);
    expect(status.missing).toEqual([
      'Nacionalidade',
      'Data de nascimento',
      'Gênero',
      'Documento',
      'Telefone ou e-mail',
      'País de residência',
      'Motivo da viagem',
      'Meio de transporte',
    ]);
  });

  it('nacionalidade em branco: falta "Nacionalidade", nunca vale como estrangeiro', () => {
    const status = fichaStatus(foreigner({ nationalityCountry: null }), trip, CHECK_IN, domains);
    expect(status.missing).toEqual(['Nacionalidade']);
    expect(fnrhReady(foreigner({ nationalityCountry: null }), trip, domains, CHECK_IN).ready).toBe(
      false,
    );
  });

  it('menor de idade no check-in sem responsável: falta "Documento do responsável"', () => {
    const minor = brazilian({ birthDate: new Date('2013-03-11T00:00:00Z') });
    const status = fichaStatus(minor, trip, CHECK_IN, domains);
    expect(status.complete).toBe(false);
    expect(status.missing).toContain('Documento do responsável');
    expect(
      fichaStatus({ ...minor, guardianDocumentEnc: 'selado' }, trip, CHECK_IN, domains).complete,
    ).toBe(true);
    // Responsável que é hóspede da reserva também serve.
    expect(
      fichaStatus({ ...minor, guardianGuestId: 'g-1' }, trip, CHECK_IN, domains).complete,
    ).toBe(true);
  });

  it('faz 18 anos no dia do check-in: já não precisa de responsável', () => {
    const adult = brazilian({ birthDate: new Date('2012-03-10T00:00:00Z') });
    expect(fichaStatus(adult, trip, CHECK_IN, domains).missing).not.toContain(
      'Documento do responsável',
    );
  });

  it('estrangeiro sem CPF, com passaporte e morando fora: completa, sem endereço', () => {
    expect(fichaStatus(foreigner(), trip, CHECK_IN, domains)).toEqual({
      complete: true,
      missing: [],
      stale: [],
    });
  });

  it('brasileiro sem CPF: falta CPF, mesmo com outro documento', () => {
    const status = fichaStatus(
      brazilian({ cpfEnc: null, documentType: 'RG', documentNumberEnc: 'selado' }),
      trip,
      CHECK_IN,
      domains,
    );
    expect(status.missing).toEqual(['CPF']);
  });

  it('mora no Brasil sem endereço: pede CEP, rua, número, bairro e cidade', () => {
    const status = fichaStatus(
      brazilian({ zipCode: null, street: null, number: null, district: null, cityCode: null }),
      trip,
      CHECK_IN,
      domains,
    );
    expect(status.missing).toEqual(['CEP', 'Rua', 'Número', 'Bairro', 'Cidade']);
  });

  it('brasileiro da 5A depois da migração (país BR, gênero mapeado): completa e pronta', () => {
    // A migração preencheu `nationality_country = 'BR'` a partir de `BRASILEIRO` e mapeou
    // FEMININO → MULHER e LAZER → LAZER_FERIAS.
    const migrated = brazilian({ nationalityCountry: 'BR', gender: 'MULHER' });
    expect(fichaStatus(migrated, trip, CHECK_IN, domains).complete).toBe(true);
    expect(fnrhReady(migrated, trip, domains, CHECK_IN)).toEqual({ ready: true, reasons: [] });
    // `PaisNacionalidade_id` sai de `nationalityCountry`, já no formato ISO da v2.
    expect(migrated.nationalityCountry).toBe('BR');
  });
});

describe('fnrhReady', () => {
  it('estrangeiro com passaporte: pronto', () => {
    expect(fnrhReady(foreigner(), trip, domains, CHECK_IN)).toEqual({ ready: true, reasons: [] });
  });

  it('estrangeiro só com DNI: ficha completa, mas não vai ao governo', () => {
    const guest = foreigner({ documentType: 'DNI' });
    expect(fichaStatus(guest, trip, CHECK_IN, domains).complete).toBe(true);
    expect(fnrhReady(guest, trip, domains, CHECK_IN)).toEqual({
      ready: false,
      reasons: [GOV_DOCUMENT_REQUIRED],
    });
    expect(GOV_DOCUMENT_REQUIRED).toBe('Para o governo, informe CPF ou passaporte.');
  });

  it('estrangeiro com CPF (sem passaporte): pronto', () => {
    const guest = foreigner({ cpfEnc: 'selado', documentType: null, documentNumberEnc: null });
    expect(fnrhReady(guest, trip, domains, CHECK_IN).ready).toBe(true);
  });

  it('menor (17 no check-in) sem CPF nem passaporte, com documento do responsável: pronto', () => {
    const minor = brazilian({
      birthDate: new Date('2012-06-01T00:00:00Z'),
      cpfEnc: null,
      guardianDocumentEnc: 'selado',
    });
    expect(fnrhReady(minor, trip, domains, CHECK_IN)).toEqual({ ready: true, reasons: [] });
  });

  it('menor com responsável hóspede: pronto só se o responsável tem CPF ou passaporte', () => {
    const minor = brazilian({ birthDate: new Date('2012-06-01T00:00:00Z'), cpfEnc: null });
    const withGuardian = { ...minor, guardianGuestId: 'g-1' };
    const ok = { cpfEnc: 'selado', documentType: null, documentNumberEnc: null };
    const rg = { cpfEnc: null, documentType: 'RG', documentNumberEnc: 'selado' };
    expect(fnrhReady(withGuardian, trip, domains, CHECK_IN, ok).ready).toBe(true);
    expect(fnrhReady(withGuardian, trip, domains, CHECK_IN, rg)).toEqual({
      ready: false,
      reasons: ['Documento do responsável'],
    });
  });

  it('menor sem documento nenhum: não está pronto', () => {
    const minor = brazilian({ birthDate: new Date('2012-06-01T00:00:00Z'), cpfEnc: null });
    const ready = fnrhReady(minor, trip, domains, CHECK_IN);
    expect(ready.ready).toBe(false);
    expect(ready.reasons).toContain('Documento do responsável');
  });

  it('brasileiro sem CPF: falta "CPF"', () => {
    const ready = fnrhReady(brazilian({ cpfEnc: null }), trip, domains, CHECK_IN);
    expect(ready).toEqual({ ready: false, reasons: ['CPF'] });
  });
});

describe('guardianDocumentFor', () => {
  const none = { cpf: null, documentType: null, documentNumber: null };

  it('responsável hóspede com CPF: CPF', () => {
    expect(
      guardianDocumentFor({
        guardianGuest: { ...none, cpf: '52998224725', documentType: 'PASSAPORTE' },
        guardianDocument: null,
      }),
    ).toEqual({ documentNumber: '52998224725', documentType: 'CPF' });
  });

  it('responsável hóspede só com passaporte: PASSAPORTE', () => {
    expect(
      guardianDocumentFor({
        guardianGuest: { ...none, documentType: 'PASSAPORTE', documentNumber: 'ab 123456' },
        guardianDocument: null,
      }),
    ).toEqual({ documentNumber: 'AB123456', documentType: 'PASSAPORTE' });
  });

  it('documento digitado: CPF válido vira CPF; o resto, passaporte', () => {
    expect(
      guardianDocumentFor({ guardianGuest: null, guardianDocument: '529.982.247-25' }),
    ).toEqual({ documentNumber: '52998224725', documentType: 'CPF' });
    expect(guardianDocumentFor({ guardianGuest: null, guardianDocument: 'ab 123' })).toEqual({
      documentNumber: 'AB123',
      documentType: 'PASSAPORTE',
    });
  });

  it('nada aproveitável: null', () => {
    expect(guardianDocumentFor({ guardianGuest: null, guardianDocument: null })).toBeNull();
    expect(guardianDocumentFor({ guardianGuest: null, guardianDocument: ' - ' })).toBeNull();
    expect(guardianDocumentFor({ guardianGuest: none, guardianDocument: '' })).toBeNull();
  });
});

describe('fichaSchemaFor', () => {
  const schema = fichaSchemaFor(domains);

  it('aceita ficha parcial e transforma vazio em null', () => {
    const parsed = schema.parse({ name: ' Ana ', gender: '', zipCode: '01310-100' });
    expect(parsed.name).toBe('Ana');
    expect(parsed.gender).toBeNull();
    expect(parsed.zipCode).toBe('01310100');
  });

  it('recusa código fora do domínio, CPF inválido, data inexistente e cidade fora do formato', () => {
    const result = schema.safeParse({
      name: 'Ana',
      gender: 'FEMININO',
      cpf: '111.111.111-11',
      birthDate: '2001-02-30',
      cityCode: '123',
      residenceCountry: 'ZZ',
    });
    expect(result.success).toBe(false);
    const paths = result.error!.issues.map((i) => i.path[0]);
    expect(paths).toEqual(
      expect.arrayContaining(['gender', 'cpf', 'birthDate', 'cityCode', 'residenceCountry']),
    );
  });

  it('código desativado pelo governo: recusado com "Escolha de novo"', () => {
    const d = domainsWith([['fnrh/motivos_viagem', 'LAZER_FERIAS']]);
    const result = fichaSchemaFor(d).safeParse({ name: 'Ana', travelReason: 'LAZER_FERIAS' });
    expect(result.success).toBe(false);
    expect(result.error!.issues).toEqual([
      expect.objectContaining({ path: ['travelReason'], message: STALE_OPTION }),
    ]);
    expect(STALE_OPTION).toBe(
      'A opção anterior não existe mais na ficha do governo. Escolha de novo.',
    );
  });

  it('tipo de documento local (RG) é aceito; CPF não é tipo de documento', () => {
    expect(schema.safeParse({ name: 'Ana', documentType: 'RG' }).success).toBe(true);
    expect(schema.safeParse({ name: 'Ana', documentType: 'CPF' }).success).toBe(false);
  });

  it('completeFichaSchemaFor recusa ficha de menor sem responsável', () => {
    const result = completeFichaSchemaFor(domains, CHECK_IN).safeParse({
      name: 'Ana Souza',
      email: 'ana@example.com',
      nationalityCountry: 'AR',
      residenceCountry: 'AR',
      gender: 'MULHER',
      birthDate: '2015-01-01',
      documentType: 'PASSAPORTE',
      documentNumber: 'AB123456',
      travelReason: 'LAZER_FERIAS',
      transportMode: 'AVIAO',
    });
    expect(result.success).toBe(false);
    expect(result.error!.issues.map((i) => i.path[0])).toEqual(['guardianDocument']);
  });
});

describe('nascimento depois da chegada', () => {
  it('completeFichaSchemaFor recusa no campo birthDate', () => {
    const result = completeFichaSchemaFor(domains, CHECK_IN).safeParse({
      name: 'Ana Souza',
      email: 'ana@example.com',
      nationalityCountry: 'AR',
      residenceCountry: 'AR',
      gender: 'MULHER',
      birthDate: '2030-03-11',
      documentType: 'PASSAPORTE',
      documentNumber: 'AB123456',
      guardianDocument: 'DNI 123',
      travelReason: 'LAZER_FERIAS',
      transportMode: 'AVIAO',
    });
    expect(result.success).toBe(false);
    expect(result.error!.issues.map((i) => i.path[0])).toEqual(['birthDate']);
  });
});
