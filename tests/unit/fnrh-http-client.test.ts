import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

import type { LocalDate } from '@/lib/dates';
import { FnrhError, type RegisterBody } from '@/modules/fnrh/api/client';
import { FakeFnrh } from '@/modules/fnrh/api/fake-client';
import { FNRH_FIELDS, fnrhDetailFor } from '@/modules/fnrh/api/fields';
import {
  fnrhAvailable,
  fnrhEnvironment,
  getFnrhClient,
  setFnrhClientForTests,
} from '@/modules/fnrh/api/get-client';
import { HttpFnrhClient } from '@/modules/fnrh/api/http-client';

type Call = { url: string; init: RequestInit & { headers: Record<string, string> } };

let calls: Call[];
let responder: (call: Call) => Response | Promise<Response>;

function json(body: unknown, status = 200): Response {
  return new Response(JSON.stringify(body), {
    status,
    headers: { 'content-type': 'application/json' },
  });
}

const BASE = 'https://hom-lowcode.serpro.gov.br/FNRH_API/rest/v2';
const client = new HttpFnrhClient(`${BASE}/`);
const CRED = { user: 'u', key: 'k', requesterCpf: '529.982.247-25' };

const body: RegisterBody = {
  reserva: {
    numero_reserva: 'ABC123',
    data_entrada: '2027-01-10',
    data_saida: '2027-01-12',
    quantidade_hospede_adulto: 1,
    quantidade_hospede_menor: 0,
    origem_reserva_id: 'MEIOHOSPEDAGEM',
  },
  dados_hospede: [
    {
      is_principal: true,
      situacao_hospede: 'CHECKIN_REALIZADO',
      check_in_em: '2027-01-10T17:00:00.000Z',
      dados_pessoais: {
        nome: 'Ana Souza',
        PaisNacionalidade_id: 'BR',
        genero_id: 'MULHER',
        data_nascimento: '1990-05-01',
        documento_id: { numero_documento: '12345678909', tipo_documento_id: 'CPF' },
        contato: {
          telefone: '11999990000',
          PaisResidencia_id: 'BR',
          cidade_id: 3550308,
          estado_id: 'SP',
        },
      },
      dados_ficha: { motivo_viagem_id: 'LAZER_FERIAS', meio_transporte_id: 'AUTOMOVEL' },
    },
  ],
};

const registerOk = {
  dados: {
    reserva: { reserva_id: 'R-1', numero_reserva: 'ABC123' },
    dados_hospedes: [{ hospede_id: 'H-1', hospede: { is_principal: true } }],
  },
};

beforeEach(() => {
  calls = [];
  responder = () => json({ dados: [] });
  vi.stubGlobal(
    'fetch',
    vi.fn(async (url: string | URL, init: Call['init']) => {
      const call = { url: String(url), init };
      calls.push(call);
      return responder(call);
    }),
  );
});
afterEach(() => {
  vi.unstubAllGlobals();
  vi.unstubAllEnvs();
  vi.restoreAllMocks();
  setFnrhClientForTests(null);
});

async function failure(promise: Promise<unknown>): Promise<FnrhError> {
  try {
    await promise;
  } catch (err) {
    expect(err).toBeInstanceOf(FnrhError);
    return err as FnrhError;
  }
  throw new Error('esperava FnrhError');
}

describe('HttpFnrhClient: autenticação e headers', () => {
  it('Basic com base64 de usuário:chave e timeout', async () => {
    await client.listDomain(CRED, 'pessoas/generos');
    const { url, init } = calls[0]!;
    expect(url).toBe(`${BASE}/dominios/pessoas/generos`);
    expect(init.method).toBe('GET');
    expect(init.headers.Authorization).toBe(`Basic ${Buffer.from('u:k').toString('base64')}`);
    expect(init.signal).toBeInstanceOf(AbortSignal);
  });

  it('cpf_solicitante (só dígitos) no registerStay e ausente no listDomain', async () => {
    responder = ({ url }) =>
      url.includes('/hospedagem/registrar') ? json(registerOk) : json({ dados: [] });
    await client.registerStay(CRED, body);
    const post = calls.find((c) => c.url.endsWith('/hospedagem/registrar'))!;
    expect(post.init.method).toBe('POST');
    expect(post.init.headers.cpf_solicitante).toBe('52998224725');
    expect(post.init.headers['Content-Type']).toBe('application/json');
    expect(JSON.parse(String(post.init.body))).toEqual(body);

    calls = [];
    await client.listDomain(CRED, 'pessoas/racas');
    expect(calls[0]!.init.headers).not.toHaveProperty('cpf_solicitante');
  });
});

describe('HttpFnrhClient: mapa de erros', () => {
  it.each([
    [401, 'UNAUTHORIZED'],
    [403, 'UNAUTHORIZED'],
    [404, 'NOT_FOUND'],
    [409, 'CONFLICT'],
    [503, 'UNAVAILABLE'],
    [500, 'UNAVAILABLE'],
  ] as const)('%i → %s', async (status, code) => {
    responder = () => json({ mensagem: 'x' }, status);
    const err = await failure(client.listDomain(CRED, 'pessoas/generos'));
    expect(err.code).toBe(code);
    expect(err.status).toBe(status);
    expect(err.detail).toBe(`FNRH_${status}`);
  });

  it('rede ou tempo esgotado → UNAVAILABLE, status 0', async () => {
    responder = () => Promise.reject(new TypeError('fetch failed para 123.456.789-09'));
    const err = await failure(client.listDomain(CRED, 'pessoas/generos'));
    expect(err).toMatchObject({ code: 'UNAVAILABLE', status: 0, detail: 'FNRH_NETWORK' });
    expect(err.message).toBe('FNRH_NETWORK');
  });

  it('400 com CPF na mensagem → FNRH_400_numero_documento, sem o CPF no erro', async () => {
    responder = () =>
      json({ mensagem: 'CPF 123.456.789-09 inválido', campo: 'numero_documento' }, 400);
    const err = await failure(client.registerStay(CRED, body));
    expect(err.code).toBe('BAD_REQUEST');
    expect(err.detail).toBe('FNRH_400_numero_documento');
    for (const piece of ['123', '456', '789', '09', '12345678909']) {
      expect(err.message).not.toContain(piece);
    }
    expect(JSON.stringify(err)).not.toMatch(/123\.?456/);
  });

  it('400 com campo fora da lista → FNRH_400', async () => {
    responder = () => json({ mensagem: 'Valor 52998224725 recusado', campo: 'cpf_do_fulano' }, 400);
    const err = await failure(client.registerStay(CRED, body));
    expect(err.detail).toBe('FNRH_400');
    expect(err.message).toBe('FNRH_400');
  });

  it('400 sem corpo JSON → FNRH_400', async () => {
    responder = () => new Response('erro', { status: 400 });
    expect((await failure(client.registerStay(CRED, body))).detail).toBe('FNRH_400');
  });

  it('resposta 200 fora do formato → UNAVAILABLE FNRH_INVALID_RESPONSE', async () => {
    responder = () => json({ outra: 'coisa' });
    const err = await failure(client.listDomain(CRED, 'pessoas/generos'));
    expect(err).toMatchObject({ code: 'UNAVAILABLE', detail: 'FNRH_INVALID_RESPONSE' });
  });
});

describe('fnrhDetailFor', () => {
  it('caminho do campo, nome em outro formato e objeto de erros por campo', () => {
    expect(fnrhDetailFor({ campo: 'dados_hospede[0].dados_pessoais.data_nascimento' })).toBe(
      'FNRH_400_data_nascimento',
    );
    expect(fnrhDetailFor({ errors: [{ field: 'NumeroDocumento', message: '123' }] })).toBe(
      'FNRH_400_numero_documento',
    );
    expect(fnrhDetailFor({ erros: { cidade_id: ['inválido'] } })).toBe('FNRH_400_cidade_id');
    expect(fnrhDetailFor({ mensagem: 'O campo genero_id é obrigatório' })).toBe(
      'FNRH_400_genero_id',
    );
  });

  it('nada reconhecível → FNRH_400; o código cabe em last_error', () => {
    expect(fnrhDetailFor(null)).toBe('FNRH_400');
    expect(fnrhDetailFor('texto')).toBe('FNRH_400');
    expect(fnrhDetailFor({ mensagem: 'Documento 52998224725 inválido' })).toBe('FNRH_400');
    for (const f of FNRH_FIELDS) expect(`FNRH_400_${f}`.length).toBeLessThanOrEqual(64);
  });
});

describe('HttpFnrhClient: endpoints', () => {
  it('check-in manda text/plain com a hora em ISO UTC', async () => {
    responder = () => json({ dados: { hospede_id: 'H-1', situacao_id: 'CHECKIN_REALIZADO' } });
    await client.checkinGuest(CRED, 'H-1', new Date('2026-12-22T15:00:00.000Z'));
    const { url, init } = calls[0]!;
    expect(url).toBe(`${BASE}/hospedes/H-1/checkin`);
    expect(init.method).toBe('PATCH');
    expect(init.headers['Content-Type']).toBe('text/plain');
    expect(init.body).toBe('2026-12-22T15:00:00.000Z');
  });

  it('check-out no endpoint próprio', async () => {
    responder = () => json({ dados: { hospede_id: 'H-1', situacao_id: 'CHECKOUT_REALIZADO' } });
    await client.checkoutGuest(CRED, 'H-1', new Date('2026-12-24T14:00:00.000Z'));
    expect(calls[0]!.url).toBe(`${BASE}/hospedes/H-1/checkout`);
    expect(calls[0]!.init.body).toBe('2026-12-24T14:00:00.000Z');
  });

  it('registerStay devolve os ids e casa o documento pela lista da reserva', async () => {
    responder = ({ url }) =>
      url.includes('/hospedagem/registrar')
        ? json(registerOk)
        : json({ dados: [{ pessoa: { numero: '12345678909' }, hospede: { hospede_id: 'H-1' } }] });
    const out = await client.registerStay(CRED, body);
    expect(out).toEqual({
      reservaId: 'R-1',
      hospedes: [{ hospedeId: 'H-1', numeroDocumento: '12345678909', isPrincipal: true }],
    });
    expect(calls[1]!.url).toBe(`${BASE}/reservas/R-1/hospedes`);
  });

  it('registerStay vale mesmo se a leitura da lista falhar (documento null)', async () => {
    responder = ({ url }) =>
      url.includes('/hospedagem/registrar') ? json(registerOk) : json({}, 503);
    const out = await client.registerStay(CRED, body);
    expect(out.hospedes).toEqual([{ hospedeId: 'H-1', numeroDocumento: null, isPrincipal: true }]);
  });

  it('testAccess usa /reservas?page_number=1 e cai para os gêneros com 404/405', async () => {
    await client.testAccess(CRED);
    expect(calls.map((c) => c.url)).toEqual([`${BASE}/reservas?page_number=1`]);

    calls = [];
    responder = ({ url }) => (url.includes('/reservas') ? json({}, 405) : json({ dados: [] }));
    await client.testAccess(CRED);
    expect(calls.map((c) => c.url)).toEqual([
      `${BASE}/reservas?page_number=1`,
      `${BASE}/dominios/pessoas/generos`,
    ]);
  });

  it('testAccess com 401 → UNAUTHORIZED, sem fallback', async () => {
    responder = () => json({}, 401);
    expect((await failure(client.testAccess(CRED))).code).toBe('UNAUTHORIZED');
    expect(calls).toHaveLength(1);
  });

  it('findReservation filtra pelo código e confere o número', async () => {
    responder = () =>
      json({ dados: [{ reserva_id: 'R-9', numero_reserva: 'ABC123' }], pagination: {} });
    expect(await client.findReservation(CRED, 'ABC123')).toEqual({ reservaId: 'R-9' });
    expect(calls[0]!.url).toBe(`${BASE}/reservas?page_number=1&codigo_reserva=ABC123`);
    responder = () => json({ dados: [{ reserva_id: 'R-8', numero_reserva: 'OUTRA' }] });
    expect(await client.findReservation(CRED, 'ABC123')).toBeNull();
  });

  it('addGuest cria a pessoa e inclui na reserva com pessoa_id', async () => {
    responder = ({ url }) =>
      url.endsWith('/pessoas') ? json({ pessoa_id: 'P-2' }) : json({ hospede_id: 'H-2' });
    const first = body.dados_hospede[0]!;
    const guest = {
      situacao_hospede: first.situacao_hospede,
      check_in_em: first.check_in_em,
      dados_pessoais: first.dados_pessoais,
      dados_ficha: first.dados_ficha,
    };
    const out = await client.addGuest(CRED, 'R-1', guest);
    expect(out).toEqual({ hospedeId: 'H-2' });
    expect(calls[0]!.init.headers.cpf_solicitante).toBe('52998224725');
    expect(JSON.parse(String(calls[0]!.init.body))).toEqual({ pessoa: guest.dados_pessoais });
    expect(calls[1]!.url).toBe(`${BASE}/reservas/R-1/hospedes`);
    expect(JSON.parse(String(calls[1]!.init.body))).toEqual({
      pessoa_id: 'P-2',
      is_principal: false,
      situacao_hospede_id: 'CHECKIN_REALIZADO',
      checkin_em: '2027-01-10T17:00:00.000Z',
      fnrh: { motivo_viagem_id: 'LAZER_FERIAS', meio_transporte_id: 'AUTOMOVEL' },
    });
  });

  it('listPrecheckins: janela, não vinculados e dados da pessoa', async () => {
    responder = ({ url }) =>
      url.includes('/pre-checkins')
        ? json({
            dados: [
              {
                hospede_id: 'H-5',
                nome: 'Bia',
                numero_documento: '52998224725',
                tipo_documento: 'CPF',
              },
            ],
          })
        : json({
            dados: {
              Pessoa: {
                documento: {
                  numero_documento: '52998224725',
                  tipo_documento: { id: 'CPF', label: 'CPF' },
                },
                dado_pessoal: {
                  nome: 'Bia Lima',
                  nome_social: '',
                  genero: { id: 'MULHER', label: 'Mulher' },
                  data_nascimento: '1992-03-04',
                  raca_id: { id: 'PARDA', label: 'Parda' },
                  PaisNacionalidade_id: 'BR',
                },
                contato: {
                  email: 'bia@example.com',
                  telefone: '',
                  endereco: {
                    PaisResidencia_id: 'BR',
                    cep: '01001000',
                    cidade: { id: 3550308, estado: { uf: 'SP' } },
                  },
                },
              },
            },
          });
    const out = await client.listPrecheckins(CRED, {
      from: '2027-01-10' as LocalDate,
      to: '2027-01-17' as LocalDate,
      linked: false,
    });
    expect(calls[0]!.url).toBe(
      `${BASE}/hospedes/pre-checkins?exibir_vinculado=false&data_inicio=2027-01-10&data_fim=2027-01-17`,
    );
    expect(calls[1]!.url).toBe(`${BASE}/hospedes/H-5`);
    expect(out).toEqual([
      {
        hospedeId: 'H-5',
        nome: 'Bia Lima',
        nomeSocial: null,
        nacionalidade: 'BR',
        genero: 'MULHER',
        dataNascimento: '1992-03-04',
        documento: { tipo: 'CPF', numero: '52998224725' },
        contato: {
          email: 'bia@example.com',
          telefone: null,
          cep: '01001000',
          logradouro: null,
          numero: null,
          complemento: null,
          bairro: null,
          paisResidencia: 'BR',
          cidadeId: 3550308,
          uf: 'SP',
        },
        raca: 'PARDA',
        deficiencia: null,
        tipoDeficiencia: null,
      },
    ]);
  });
});

describe('getFnrhClient e ambiente', () => {
  function clearEnv(): void {
    vi.stubEnv('FNRH_BASE_URL', '');
    vi.stubEnv('FNRH_FAKE', '');
  }

  it('sem URL nem fake → null, não disponível', () => {
    clearEnv();
    expect(getFnrhClient()).toBeNull();
    expect(fnrhAvailable()).toBe(false);
    expect(fnrhEnvironment()).toBeNull();
  });

  it('URL de homologação e de produção pelo host', () => {
    clearEnv();
    vi.stubEnv('FNRH_BASE_URL', BASE);
    expect(getFnrhClient()).toBeInstanceOf(HttpFnrhClient);
    expect(fnrhAvailable()).toBe(true);
    expect(fnrhEnvironment()).toBe('homologacao');
    vi.stubEnv('FNRH_BASE_URL', 'https://fnrh.turismo.serpro.gov.br/FNRH_API/rest/v2');
    expect(fnrhEnvironment()).toBe('producao');
  });

  it('FNRH_FAKE=1 fora de produção → o fake do processo', () => {
    clearEnv();
    vi.stubEnv('NODE_ENV', 'test');
    vi.stubEnv('FNRH_FAKE', '1');
    expect(getFnrhClient()).toBeInstanceOf(FakeFnrh);
    expect(fnrhEnvironment()).toBe('fake');
  });

  it('FNRH_FAKE=1 em produção com endereço público é ignorado', () => {
    clearEnv();
    vi.stubEnv('NODE_ENV', 'production');
    vi.stubEnv('APP_URL', 'https://phzm.example.com');
    vi.stubEnv('FNRH_FAKE', '1');
    expect(getFnrhClient()).toBeNull();
  });

  it('setFnrhClientForTests vence o ambiente', () => {
    clearEnv();
    const fake = new FakeFnrh();
    setFnrhClientForTests(fake);
    expect(getFnrhClient()).toBe(fake);
    expect(fnrhEnvironment()).toBe('fake');
  });
});
