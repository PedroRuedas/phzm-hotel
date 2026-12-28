import { describe, expect, it } from 'vitest';

import type { LocalDate } from '@/lib/dates';
import {
  FnrhPayloadError,
  buildAddGuestBody,
  buildRegisterBody,
  eventTimeFallback,
  toFnrhPessoa,
  type FnrhGuestInput,
  type FnrhRegisterReservation,
} from '@/modules/fnrh/payload';
import { guardianDocumentFor } from '@/modules/guests/guardian-document';

const d = (s: string) => s as LocalDate;

function brazilian(over: Partial<FnrhGuestInput> = {}): FnrhGuestInput {
  return {
    guestId: 'g-ana',
    name: 'Ana Souza',
    birthDate: d('1990-05-20'),
    gender: 'MULHER',
    cpf: '123.456.789-09',
    documentType: null,
    documentNumber: null,
    nationalityCountry: 'BR',
    residenceCountry: 'BR',
    cityCode: '3550308',
    uf: 'SP',
    street: 'Rua das Flores',
    number: '100',
    district: 'Centro',
    zip: '01001-000',
    email: 'ana@example.com',
    phone: '+5511999990000',
    guardianDocument: null,
    ...over,
  };
}

function foreigner(over: Partial<FnrhGuestInput> = {}): FnrhGuestInput {
  return {
    guestId: 'g-juan',
    name: 'Juan Pérez',
    birthDate: d('1985-02-01'),
    gender: 'HOMEM',
    cpf: null,
    documentType: 'PASSAPORTE',
    documentNumber: 'ab 123456',
    nationalityCountry: 'AR',
    residenceCountry: 'AR',
    cityCode: null,
    uf: null,
    street: null,
    number: null,
    district: null,
    zip: null,
    email: 'juan@example.com',
    phone: null,
    guardianDocument: null,
    ...over,
  };
}

function reservation(over: Partial<FnrhRegisterReservation> = {}): FnrhRegisterReservation {
  return {
    code: 'R-1001',
    channel: 'DIRECT',
    stays: [{ checkIn: d('2027-01-10'), checkOut: d('2027-01-12') }],
    checkedInAt: new Date('2027-01-10T17:00:00.000Z'),
    checkedOutAt: null,
    travelReason: 'LAZER_FERIAS',
    transportMode: 'AUTOMOVEL',
    status: 'CHECKED_IN',
    ...over,
  };
}

describe('toFnrhPessoa', () => {
  it('brasileiro com CPF: documento só com dígitos, cidade IBGE como número e UF no contato', () => {
    const p = toFnrhPessoa(brazilian(), null);
    expect(p).toEqual({
      nome: 'Ana Souza',
      PaisNacionalidade_id: 'BR',
      genero_id: 'MULHER',
      data_nascimento: '1990-05-20',
      documento_id: { numero_documento: '12345678909', tipo_documento_id: 'CPF' },
      contato: {
        email: 'ana@example.com',
        telefone: '+5511999990000',
        cep: '01001000',
        logradouro: 'Rua das Flores',
        numero: '100',
        bairro: 'Centro',
        PaisResidencia_id: 'BR',
        cidade_id: 3550308,
        estado_id: 'SP',
      },
    });
  });

  it('nome social e complemento vão quando preenchidos', () => {
    const p = toFnrhPessoa(brazilian({ socialName: 'Aninha', complement: 'Apto 12' }), null);
    expect(p.nome_social).toBe('Aninha');
    expect(p.contato.complemento).toBe('Apto 12');
  });

  it('estrangeiro com passaporte morando na Argentina: sem cidade nem UF', () => {
    const p = toFnrhPessoa(foreigner({ cityCode: '3550308', uf: 'SP' }), null);
    expect(p.documento_id).toEqual({
      numero_documento: 'AB123456',
      tipo_documento_id: 'PASSAPORTE',
    });
    expect(p.PaisNacionalidade_id).toBe('AR');
    expect(p.contato.PaisResidencia_id).toBe('AR');
    expect(p.contato).not.toHaveProperty('cidade_id');
    expect(p.contato).not.toHaveProperty('estado_id');
    expect(p.contato).not.toHaveProperty('telefone');
  });

  it('estrangeiro com CPF manda o CPF, mesmo tendo passaporte', () => {
    const p = toFnrhPessoa(foreigner({ cpf: '12345678909' }), null);
    expect(p.documento_id).toEqual({ numero_documento: '12345678909', tipo_documento_id: 'CPF' });
  });

  it('documento que o governo não aceita (RG) não vai em documento_id', () => {
    const p = toFnrhPessoa(foreigner({ documentType: 'RG', documentNumber: '1234567' }), null);
    expect(p).not.toHaveProperty('documento_id');
  });

  it('sem dados sensíveis: nenhuma chave de raça ou deficiência', () => {
    const p = toFnrhPessoa(brazilian(), null);
    expect(p).not.toHaveProperty('raca_id');
    expect(p).not.toHaveProperty('deficiencia_id');
    expect(p).not.toHaveProperty('tipo_deficiencia_id');
  });

  it('só o que foi declarado: raça em branco fica de fora', () => {
    const p = toFnrhPessoa(brazilian(), { race: null, disability: 'NAO', disabilityType: null });
    expect(p).not.toHaveProperty('raca_id');
    expect(p.deficiencia_id).toBe('NAO');
    expect(p).not.toHaveProperty('tipo_deficiencia_id');
  });

  it('SIM + FISICA: as duas chaves', () => {
    const p = toFnrhPessoa(brazilian(), {
      race: 'PARDA',
      disability: 'SIM',
      disabilityType: 'FISICA',
    });
    expect(p.raca_id).toBe('PARDA');
    expect(p.deficiencia_id).toBe('SIM');
    expect(p.tipo_deficiencia_id).toBe('FISICA');
  });

  it('dado obrigatório faltando: erro só com o nome do campo, nunca o valor', () => {
    expect(() => toFnrhPessoa(brazilian({ nationalityCountry: null }), null)).toThrow(
      new FnrhPayloadError('PaisNacionalidade_id'),
    );
    expect(() => toFnrhPessoa(brazilian({ residenceCountry: null }), null)).toThrow(
      /^FNRH_PAYLOAD_PaisResidencia_id$/,
    );
    expect(() => toFnrhPessoa(brazilian({ cityCode: '35503' }), null)).toThrow(
      /^FNRH_PAYLOAD_cidade_id$/,
    );
  });
});

describe('buildRegisterBody', () => {
  const ana = {
    isPrimary: true,
    pessoa: toFnrhPessoa(brazilian(), null),
    birthDate: d('1990-05-20'),
  };

  it('reserva: código, datas, origem e nenhum numero_reserva_ota', () => {
    const body = buildRegisterBody(reservation(), [ana]);
    expect(body.reserva).toEqual({
      numero_reserva: 'R-1001',
      data_entrada: '2027-01-10',
      data_saida: '2027-01-12',
      quantidade_hospede_adulto: 1,
      quantidade_hospede_menor: 0,
      origem_reserva_id: 'MEIOHOSPEDAGEM',
    });
    expect(body.reserva).not.toHaveProperty('numero_reserva_ota');
  });

  it('duas estadias (10–12 e 12–15 de janeiro): menor entrada e maior saída', () => {
    const body = buildRegisterBody(
      reservation({
        stays: [
          { checkIn: d('2027-01-12'), checkOut: d('2027-01-15') },
          { checkIn: d('2027-01-10'), checkOut: d('2027-01-12') },
        ],
      }),
      [ana],
    );
    expect(body.reserva.data_entrada).toBe('2027-01-10');
    expect(body.reserva.data_saida).toBe('2027-01-15');
  });

  it('2 adultos e 1 criança de 9 anos: 2 / 1, pela idade na entrada', () => {
    const leo = {
      isPrimary: false,
      pessoa: toFnrhPessoa(brazilian({ name: 'Leo' }), null),
      birthDate: d('1988-01-01'),
    };
    const bia = {
      isPrimary: false,
      pessoa: toFnrhPessoa(brazilian({ name: 'Bia', cpf: null, birthDate: d('2017-06-01') }), null),
      birthDate: d('2017-06-01'),
    };
    const body = buildRegisterBody(reservation(), [ana, leo, bia]);
    expect(body.reserva.quantidade_hospede_adulto).toBe(2);
    expect(body.reserva.quantidade_hospede_menor).toBe(1);
    expect(body.dados_hospede.map((h) => h.is_principal)).toEqual([true, false, false]);
  });

  it('faz 18 anos no dia da entrada: conta como adulto', () => {
    const teen = { isPrimary: false, pessoa: ana.pessoa, birthDate: d('2009-01-10') };
    const body = buildRegisterBody(reservation(), [ana, teen]);
    expect(body.reserva.quantidade_hospede_adulto).toBe(2);
    expect(body.reserva.quantidade_hospede_menor).toBe(0);
  });

  it.each(['BOOKING', 'AIRBNB'] as const)('canal %s vira OTA', (channel) => {
    expect(buildRegisterBody(reservation({ channel }), [ana]).reserva.origem_reserva_id).toBe(
      'OTA',
    );
  });

  it.each(['DIRECT', 'DESK', 'WHATSAPP', 'OTHER'] as const)(
    'canal %s vira MEIOHOSPEDAGEM',
    (channel) => {
      expect(buildRegisterBody(reservation({ channel }), [ana]).reserva.origem_reserva_id).toBe(
        'MEIOHOSPEDAGEM',
      );
    },
  );

  it('hospedado: CHECKIN_REALIZADO com a hora gravada do check-in, sem check_out_em', () => {
    const [h] = buildRegisterBody(reservation(), [ana]).dados_hospede;
    expect(h).toEqual({
      is_principal: true,
      situacao_hospede: 'CHECKIN_REALIZADO',
      check_in_em: '2027-01-10T17:00:00.000Z',
      dados_pessoais: ana.pessoa,
      dados_ficha: { motivo_viagem_id: 'LAZER_FERIAS', meio_transporte_id: 'AUTOMOVEL' },
    });
    expect(h).not.toHaveProperty('check_out_em');
    expect(h).not.toHaveProperty('responsavel');
  });

  it('já saiu: CHECKOUT_REALIZADO com check_out_em', () => {
    const [h] = buildRegisterBody(
      reservation({ status: 'CHECKED_OUT', checkedOutAt: new Date('2027-01-12T13:30:00.000Z') }),
      [ana],
    ).dados_hospede;
    expect(h?.situacao_hospede).toBe('CHECKOUT_REALIZADO');
    expect(h?.check_out_em).toBe('2027-01-12T13:30:00.000Z');
  });

  it('menor com responsável (guardianDocumentFor): documento do responsável com o tipo dele', () => {
    const cpfGuardian = guardianDocumentFor({
      guardianGuest: null,
      guardianDocument: '123.456.789-09',
    });
    const passportGuardian = guardianDocumentFor({
      guardianGuest: { cpf: null, documentType: 'PASSAPORTE', documentNumber: 'xy 98765' },
      guardianDocument: null,
    });
    const kid = (guardian: typeof cpfGuardian) => ({
      isPrimary: false,
      pessoa: toFnrhPessoa(brazilian({ name: 'Bia', cpf: null, birthDate: d('2017-06-01') }), null),
      birthDate: d('2017-06-01'),
      guardian,
    });
    const body = buildRegisterBody(reservation(), [ana, kid(cpfGuardian), kid(passportGuardian)]);
    expect(body.dados_hospede[1]?.dados_pessoais).not.toHaveProperty('documento_id');
    expect(body.dados_hospede[1]?.responsavel).toEqual({
      numero_documento: '12345678909',
      tipo_documento_id: 'CPF',
    });
    expect(body.dados_hospede[2]?.responsavel).toEqual({
      numero_documento: 'XY98765',
      tipo_documento_id: 'PASSAPORTE',
    });
  });

  it('adulto com documento de responsável antigo: responsável não vai', () => {
    const guardian = guardianDocumentFor({ guardianGuest: null, guardianDocument: '12345678909' });
    const [h] = buildRegisterBody(reservation(), [{ ...ana, guardian }]).dados_hospede;
    expect(h).not.toHaveProperty('responsavel');
  });

  it('sem motivo da viagem ou meio de transporte: erro com o nome do campo', () => {
    expect(() => buildRegisterBody(reservation({ travelReason: null }), [ana])).toThrow(
      new FnrhPayloadError('motivo_viagem_id'),
    );
    expect(() => buildRegisterBody(reservation({ transportMode: null }), [ana])).toThrow(
      new FnrhPayloadError('meio_transporte_id'),
    );
  });

  it('reserva que ainda não entrou, ou saiu sem a hora da saída: erro em vez de corpo errado', () => {
    expect(() => buildRegisterBody(reservation({ status: 'CONFIRMED' }), [ana])).toThrow(
      new FnrhPayloadError('situacao_hospede'),
    );
    expect(() =>
      buildRegisterBody(reservation({ status: 'CHECKED_OUT', checkedOutAt: null }), [ana]),
    ).toThrow(new FnrhPayloadError('check_out_em'));
  });

  it('sem hóspede ou sem estadia: erro', () => {
    expect(() => buildRegisterBody(reservation(), [])).toThrow(
      new FnrhPayloadError('dados_hospede'),
    );
    expect(() => buildRegisterBody(reservation({ stays: [] }), [ana])).toThrow(
      new FnrhPayloadError('data_entrada'),
    );
  });
});

describe('buildAddGuestBody', () => {
  it('o mesmo hóspede do registro, sem is_principal', () => {
    const pessoa = toFnrhPessoa(
      brazilian({ name: 'Bia', cpf: null, birthDate: d('2017-06-01') }),
      null,
    );
    const guardian = guardianDocumentFor({ guardianGuest: null, guardianDocument: '12345678909' });
    const body = buildAddGuestBody(reservation(), { pessoa, birthDate: d('2017-06-01'), guardian });
    expect(body).toEqual({
      situacao_hospede: 'CHECKIN_REALIZADO',
      check_in_em: '2027-01-10T17:00:00.000Z',
      dados_pessoais: pessoa,
      responsavel: { numero_documento: '12345678909', tipo_documento_id: 'CPF' },
      dados_ficha: { motivo_viagem_id: 'LAZER_FERIAS', meio_transporte_id: 'AUTOMOVEL' },
    });
    expect(body).not.toHaveProperty('is_principal');
  });
});

describe('eventTimeFallback', () => {
  it('data de entrada no horário de check-in do hotel, em UTC', () => {
    expect(eventTimeFallback(d('2027-01-10'), 'America/Sao_Paulo', '14:00').toISOString()).toBe(
      '2027-01-10T17:00:00.000Z',
    );
    expect(eventTimeFallback(d('2027-01-10'), 'America/Manaus', '09:30').toISOString()).toBe(
      '2027-01-10T13:30:00.000Z',
    );
  });

  it('horário fora do formato HH:mm: erro', () => {
    expect(() => eventTimeFallback(d('2027-01-10'), 'America/Sao_Paulo', '25:00')).toThrow(
      RangeError,
    );
  });
});
