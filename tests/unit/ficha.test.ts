import { describe, expect, it } from 'vitest';

import type { LocalDate } from '@/lib/dates';
import {
  FNRH_DOMAINS_VERSION,
  DOCUMENT_TYPES,
  GENDERS,
  TRANSPORT_MODES,
  TRAVEL_REASONS,
} from '@/modules/guests/fnrh-domains';
import {
  completeFichaSchema,
  fichaSchema,
  fichaStatus,
  type FichaGuest,
  type FichaReservation,
} from '@/modules/guests/ficha-rules';

const CHECK_IN = '2030-03-10' as LocalDate;

/** Hóspede brasileiro, maior, morando no Brasil, com tudo preenchido. */
function brazilian(overrides: Partial<FichaGuest> = {}): FichaGuest {
  return {
    name: 'Ana Souza',
    phone: '+5511987654321',
    email: null,
    nationalityType: 'BRASILEIRO',
    nationalityCountry: 'BR',
    residenceCountry: 'BR',
    gender: 'FEMININO',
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

const trip: FichaReservation = { travelReason: 'LAZER', transportMode: 'AVIAO' };

describe('domínios da FNRH', () => {
  it('versão do manual e listas com código e rótulo', () => {
    expect(FNRH_DOMAINS_VERSION).toBe('2026-01-28');
    for (const list of [GENDERS, DOCUMENT_TYPES, TRAVEL_REASONS, TRANSPORT_MODES]) {
      expect(list.length).toBeGreaterThan(1);
      for (const o of list) {
        expect(o.code).toMatch(/^[A-Z_]+$/);
        expect(o.label.length).toBeGreaterThan(0);
      }
    }
  });
});

describe('fichaStatus', () => {
  it('brasileiro com tudo preenchido: completa', () => {
    expect(fichaStatus(brazilian(), trip, CHECK_IN)).toEqual({ complete: true, missing: [] });
  });

  it('ficha vazia (só o nome da reserva): lista o que falta em pt-BR', () => {
    const empty: FichaGuest = {
      name: 'Ana Souza',
      phone: null,
      email: null,
      nationalityType: null,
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
    const status = fichaStatus(empty, { travelReason: null, transportMode: null }, CHECK_IN);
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

  it('menor de idade no check-in sem responsável: falta "Documento do responsável"', () => {
    const minor = brazilian({ birthDate: new Date('2013-03-11T00:00:00Z') });
    const status = fichaStatus(minor, trip, CHECK_IN);
    expect(status.complete).toBe(false);
    expect(status.missing).toContain('Documento do responsável');
    expect(fichaStatus({ ...minor, guardianDocumentEnc: 'selado' }, trip, CHECK_IN).complete).toBe(
      true,
    );
  });

  it('faz 18 anos no dia do check-in: já não precisa de responsável', () => {
    const adult = brazilian({ birthDate: new Date('2012-03-10T00:00:00Z') });
    expect(fichaStatus(adult, trip, CHECK_IN).missing).not.toContain('Documento do responsável');
  });

  it('estrangeiro sem CPF, com passaporte e morando fora: completa, sem endereço', () => {
    const foreigner = brazilian({
      nationalityType: 'ESTRANGEIRO',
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
    });
    expect(fichaStatus(foreigner, trip, CHECK_IN)).toEqual({ complete: true, missing: [] });
  });

  it('brasileiro sem CPF: falta CPF, mesmo com outro documento', () => {
    const status = fichaStatus(
      brazilian({ cpfEnc: null, documentType: 'RG', documentNumberEnc: 'selado' }),
      trip,
      CHECK_IN,
    );
    expect(status.missing).toEqual(['CPF']);
  });

  it('mora no Brasil sem endereço: pede CEP, rua, número, bairro e cidade', () => {
    const status = fichaStatus(
      brazilian({ zipCode: null, street: null, number: null, district: null, cityCode: null }),
      trip,
      CHECK_IN,
    );
    expect(status.missing).toEqual(['CEP', 'Rua', 'Número', 'Bairro', 'Cidade']);
  });

  it('estrangeiro sem país de nacionalidade: pede o país', () => {
    const status = fichaStatus(
      brazilian({
        nationalityType: 'ESTRANGEIRO',
        nationalityCountry: null,
        documentType: 'PASSAPORTE',
        documentNumberEnc: 'selado',
      }),
      trip,
      CHECK_IN,
    );
    expect(status.missing).toEqual(['País de nacionalidade']);
  });
});

describe('fichaSchema', () => {
  it('aceita ficha parcial e transforma vazio em null', () => {
    const parsed = fichaSchema.parse({ name: ' Ana ', gender: '', zipCode: '01310-100' });
    expect(parsed.name).toBe('Ana');
    expect(parsed.gender).toBeNull();
    expect(parsed.zipCode).toBe('01310100');
  });

  it('recusa código fora do domínio, CPF inválido, data inexistente e cidade fora do formato', () => {
    const result = fichaSchema.safeParse({
      name: 'Ana',
      gender: 'X',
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

  it('completeFichaSchema recusa ficha de menor sem responsável', () => {
    const result = completeFichaSchema(CHECK_IN).safeParse({
      name: 'Ana Souza',
      email: 'ana@example.com',
      nationalityType: 'ESTRANGEIRO',
      nationalityCountry: 'AR',
      residenceCountry: 'AR',
      gender: 'FEMININO',
      birthDate: '2015-01-01',
      documentType: 'PASSAPORTE',
      documentNumber: 'AB123456',
      travelReason: 'LAZER',
      transportMode: 'AVIAO',
    });
    expect(result.success).toBe(false);
    expect(result.error!.issues.map((i) => i.path[0])).toEqual(['guardianDocument']);
  });
});

describe('nascimento depois da chegada', () => {
  it('completeFichaSchema recusa no campo birthDate', () => {
    const result = completeFichaSchema(CHECK_IN).safeParse({
      name: 'Ana Souza',
      email: 'ana@example.com',
      nationalityType: 'ESTRANGEIRO',
      nationalityCountry: 'AR',
      residenceCountry: 'AR',
      gender: 'FEMININO',
      birthDate: '2030-03-11',
      documentType: 'PASSAPORTE',
      documentNumber: 'AB123456',
      guardianDocument: 'DNI 123',
      travelReason: 'LAZER',
      transportMode: 'AVIAO',
    });
    expect(result.success).toBe(false);
    expect(result.error!.issues.map((i) => i.path[0])).toEqual(['birthDate']);
  });
});
