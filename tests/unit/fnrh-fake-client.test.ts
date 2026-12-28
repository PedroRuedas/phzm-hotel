import { describe, expect, it } from 'vitest';

import type { LocalDate } from '@/lib/dates';
import {
  FnrhError,
  type AddGuestBody,
  type FnrhPrecheckin,
  type RegisterBody,
} from '@/modules/fnrh/api/client';
import { FakeFnrh } from '@/modules/fnrh/api/fake-client';

const CRED = { user: 'hotel', key: 'chave', requesterCpf: '52998224725' };

function guest(doc: string | null, principal: boolean): RegisterBody['dados_hospede'][number] {
  return {
    is_principal: principal,
    situacao_hospede: 'CHECKIN_REALIZADO',
    check_in_em: '2027-01-10T17:00:00.000Z',
    dados_pessoais: {
      nome: principal ? 'Ana' : 'Leo',
      PaisNacionalidade_id: 'BR',
      genero_id: 'HOMEM',
      data_nascimento: '1990-01-01',
      ...(doc
        ? { documento_id: { numero_documento: doc, tipo_documento_id: 'CPF' as const } }
        : {}),
      contato: { email: 'a@example.com', PaisResidencia_id: 'BR' },
    },
    dados_ficha: { motivo_viagem_id: 'LAZER_FERIAS', meio_transporte_id: 'AVIAO' },
  };
}

/** O mesmo hóspede sem `is_principal` (corpo do `addGuest`). */
function asAddGuest(g: RegisterBody['dados_hospede'][number]): AddGuestBody {
  return {
    situacao_hospede: g.situacao_hospede,
    check_in_em: g.check_in_em,
    dados_pessoais: g.dados_pessoais,
    dados_ficha: g.dados_ficha,
  };
}

function body(code = 'ABC123'): RegisterBody {
  return {
    reserva: {
      numero_reserva: code,
      data_entrada: '2027-01-10',
      data_saida: '2027-01-12',
      quantidade_hospede_adulto: 2,
      quantidade_hospede_menor: 0,
      origem_reserva_id: 'MEIOHOSPEDAGEM',
    },
    dados_hospede: [guest('52998224725', true), guest('11144477735', false)],
  };
}

async function failure(promise: Promise<unknown>): Promise<FnrhError> {
  try {
    await promise;
  } catch (err) {
    expect(err).toBeInstanceOf(FnrhError);
    return err as FnrhError;
  }
  throw new Error('esperava FnrhError');
}

describe('FakeFnrh', () => {
  it('registra com ids sequenciais a partir de idBase e guarda a chamada', async () => {
    const fake = new FakeFnrh(100);
    const out = await fake.registerStay(CRED, body());
    expect(out).toEqual({
      reservaId: 'FAKE-R-101',
      hospedes: [
        { hospedeId: 'FAKE-H-102', numeroDocumento: '52998224725', isPrincipal: true },
        { hospedeId: 'FAKE-H-103', numeroDocumento: '11144477735', isPrincipal: false },
      ],
    });
    expect(fake.callsTo('registerStay')).toHaveLength(1);
    expect(fake.callsTo('registerStay')[0]!.body).toEqual(body());
    expect(fake.registered.get('ABC123')?.reservaId).toBe('FAKE-R-101');
  });

  it('segundo registro com o mesmo numero_reserva → CONFLICT; findReservation e a lista acham', async () => {
    const fake = new FakeFnrh();
    const first = await fake.registerStay(CRED, body());
    const err = await failure(fake.registerStay(CRED, body()));
    expect(err).toMatchObject({ code: 'CONFLICT', status: 409, detail: 'FNRH_409' });
    expect(await fake.findReservation(CRED, 'ABC123')).toEqual({ reservaId: first.reservaId });
    expect(await fake.findReservation(CRED, 'OUTRA')).toBeNull();
    expect(await fake.listReservationGuests(CRED, first.reservaId)).toEqual(
      first.hospedes.map((h) => ({ hospedeId: h.hospedeId, numeroDocumento: h.numeroDocumento })),
    );
  });

  it('addGuest acrescenta o acompanhante à reserva', async () => {
    const fake = new FakeFnrh();
    const { reservaId } = await fake.registerStay(CRED, body());
    const { hospedeId } = await fake.addGuest(
      CRED,
      reservaId,
      asAddGuest(guest('39053344705', false)),
    );
    const list = await fake.listReservationGuests(CRED, reservaId);
    expect(list).toHaveLength(3);
    expect(list.at(-1)).toEqual({ hospedeId, numeroDocumento: '39053344705' });
  });

  it('failNext vale para a próxima chamada, em ordem, com o detalhe dado', async () => {
    const fake = new FakeFnrh();
    fake.failNext('BAD_REQUEST', 'FNRH_400_numero_documento');
    fake.failNext('UNAVAILABLE');
    expect(await failure(fake.registerStay(CRED, body()))).toMatchObject({
      code: 'BAD_REQUEST',
      status: 400,
      detail: 'FNRH_400_numero_documento',
    });
    expect(await failure(fake.testAccess(CRED))).toMatchObject({
      code: 'UNAVAILABLE',
      status: 503,
      detail: 'FNRH_503',
    });
    await expect(fake.testAccess(CRED)).resolves.toBeUndefined();
    // A chamada que falhou também fica registrada; o registro recusado não conta.
    expect(fake.callsTo('registerStay')).toHaveLength(1);
    expect(fake.registered.size).toBe(0);
  });

  it('domínios semeados do manual v2.1', async () => {
    const fake = new FakeFnrh();
    const generos = await fake.listDomain(CRED, 'pessoas/generos');
    expect(generos.map((g) => g.id).sort()).toEqual(['HOMEM', 'MULHER', 'NAOINFORMADO', 'OUTRO']);
    const docs = await fake.listDomain(CRED, 'pessoas/tipos_documento');
    expect(docs.map((d) => d.id).sort()).toEqual(['CPF', 'PASSAPORTE']);
    const situacoes = await fake.listDomain(CRED, 'hospedes/situacoes');
    expect(situacoes.map((s) => s.id)).toContain('CHECKOUT_REALIZADO');
  });

  it('check-in e check-out guardam a hora; pré-check-ins voltam como cópia', async () => {
    const fake = new FakeFnrh();
    const at = new Date('2026-12-22T15:00:00.000Z');
    await fake.checkinGuest(CRED, 'H-1', at);
    await fake.checkoutGuest(CRED, 'H-1', at);
    expect(fake.callsTo('checkinGuest')[0]).toMatchObject({ target: 'H-1', at });
    expect(fake.callsTo('checkoutGuest')[0]).toMatchObject({ target: 'H-1', at });

    const p: FnrhPrecheckin = {
      hospedeId: 'H-9',
      nome: 'Bia',
      nomeSocial: null,
      nacionalidade: 'BR',
      genero: 'MULHER',
      dataNascimento: '1992-03-04',
      documento: { tipo: 'CPF', numero: '52998224725' },
      contato: {
        email: null,
        telefone: null,
        cep: null,
        logradouro: null,
        numero: null,
        complemento: null,
        bairro: null,
        paisResidencia: 'BR',
        cidadeId: null,
        uf: null,
      },
      raca: 'PARDA',
      deficiencia: null,
      tipoDeficiencia: null,
    };
    fake.addPrecheckin(p);
    const q = {
      from: '2027-01-10' as LocalDate,
      to: '2027-01-17' as LocalDate,
      linked: false as const,
    };
    const out = await fake.listPrecheckins(CRED, q);
    expect(out).toEqual([p]);
    expect(out[0]).not.toBe(p);
    expect(fake.callsTo('listPrecheckins')[0]!.body).toEqual(q);
  });
});
