import { describe, expect, it } from 'vitest';

import type { LocalDate } from '@/lib/dates';
import type { FnrhPrecheckin } from '@/modules/fnrh/api/client';
import { importFichaParse, precheckinToFicha } from '@/modules/fnrh/import';
import { buildFnrhDomains, FNRH_DOMAIN_NAMES, LOCAL_LABELS } from '@/modules/guests/fnrh-domains';

const DOMAINS = buildFnrhDomains(
  FNRH_DOMAIN_NAMES.flatMap((domain) =>
    Object.entries(LOCAL_LABELS[domain]).map(([code, label]) => ({
      domain,
      code,
      label,
      active: true,
    })),
  ),
);

function precheckin(over: Partial<FnrhPrecheckin> = {}): FnrhPrecheckin {
  return {
    hospedeId: 'H-1',
    nome: 'Ana Lima',
    nomeSocial: null,
    nacionalidade: 'BR',
    genero: 'MULHER',
    dataNascimento: '1990-04-12',
    documento: { tipo: 'CPF', numero: '529.982.247-25' },
    contato: {
      email: 'ana@example.com',
      telefone: '(11) 98765-4321',
      cep: '01310-100',
      logradouro: 'Avenida Paulista',
      numero: '1000',
      complemento: 'Apto 12',
      bairro: 'Bela Vista',
      paisResidencia: 'BR',
      cidadeId: 3550308,
      uf: 'SP',
    },
    raca: 'PARDA',
    deficiencia: 'SIM',
    tipoDeficiencia: 'VISUAL',
    ...over,
  };
}

describe('precheckinToFicha', () => {
  it('descarta raça e deficiência: nenhuma chave com raca ou deficiencia', () => {
    const out = precheckinToFicha(precheckin());
    const keys = Object.keys(out).map((k) => k.toLowerCase());
    expect(keys.some((k) => k.includes('raca') || k.includes('race'))).toBe(false);
    expect(keys.some((k) => k.includes('deficiencia') || k.includes('disab'))).toBe(false);
    expect(JSON.stringify(out)).not.toMatch(/PARDA|VISUAL/);
  });

  it('mapeia pessoa e contato para os campos da ficha', () => {
    expect(precheckinToFicha(precheckin())).toEqual({
      name: 'Ana Lima',
      nationalityCountry: 'BR',
      gender: 'MULHER',
      birthDate: '1990-04-12',
      cpf: '52998224725',
      email: 'ana@example.com',
      phone: '+5511987654321',
      zipCode: '01310100',
      street: 'Avenida Paulista',
      number: '1000',
      complement: 'Apto 12',
      district: 'Bela Vista',
      residenceCountry: 'BR',
      cityCode: '3550308',
      state: 'SP',
    });
  });

  it('passaporte vai como tipo e número; campos vazios ficam de fora', () => {
    const out = precheckinToFicha(
      precheckin({
        nacionalidade: 'ar',
        dataNascimento: '1988-01-02T00:00:00',
        documento: { tipo: 'PASSAPORTE', numero: 'aa 123456' },
        contato: {
          email: null,
          telefone: null,
          cep: null,
          logradouro: null,
          numero: null,
          complemento: null,
          bairro: null,
          paisResidencia: 'AR',
          cidadeId: null,
          uf: null,
        },
      }),
    );
    expect(out).toEqual({
      name: 'Ana Lima',
      nationalityCountry: 'AR',
      gender: 'MULHER',
      birthDate: '1988-01-02',
      documentType: 'PASSAPORTE',
      documentNumber: 'AA123456',
      residenceCountry: 'AR',
    });
  });
});

describe('importFichaParse', () => {
  const checkIn = '2034-03-01' as LocalDate;

  it('valida campo a campo: o inválido vira vazio e não derruba o resto', () => {
    const parse = importFichaParse(
      precheckinToFicha(
        precheckin({ genero: 'CODIGO_NOVO', contato: { ...precheckin().contato, uf: 'XX' } }),
      ),
    );
    const data = parse(checkIn, DOMAINS);
    expect(data.gender).toBeNull();
    expect(data.state).toBeNull();
    expect(data.street).toBe('Avenida Paulista');
    expect(data.cpf).toBe('52998224725');
    expect(data.travelReason).toBeNull();
  });

  it('nascimento depois da chegada fica de fora', () => {
    const parse = importFichaParse(precheckinToFicha(precheckin({ dataNascimento: '2035-01-01' })));
    expect(parse(checkIn, DOMAINS).birthDate).toBeNull();
  });
});
