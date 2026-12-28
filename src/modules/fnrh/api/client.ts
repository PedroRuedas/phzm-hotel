/**
 * Contrato da API v2 da FNRH Digital (MTur/Serpro) que o resto do app enxerga (spec Fase 5B
 * §5.3.2). O `HttpFnrhClient` fala com o governo e o `FakeFnrh` substitui nos testes e no E2E.
 *
 * Os corpos seguem os nomes de propriedade do swagger copiado em
 * `docs/superpowers/refs/fnrh-api-v2-swagger-2026-12-22.json` (`HospedagemCompleta_ValidRequest`,
 * `DadosHospede`, `A_PessoaBase_DTO`...). Datas de estadia em `YYYY-MM-DD`; data e hora em ISO
 * 8601 UTC (`YYYY-MM-DDTHH:mm:ss.sssZ`).
 */
import type { LocalDate } from '@/lib/dates';
import type { FnrhDomainName } from '@/modules/guests/fnrh-domains';

export type { FnrhDomainName };

/** Credencial do hotel (aberta só no servidor): usuário e chave da API e o CPF do solicitante. */
export type FnrhCredential = { user: string; key: string; requesterCpf: string };

/** A API aceita só estes dois tipos de documento (§5.4.2). */
export type FnrhDocumentType = 'CPF' | 'PASSAPORTE';

/** `A_Documento_DTO`: número sem pontuação. */
export type FnrhDocumento = { numero_documento: string; tipo_documento_id: FnrhDocumentType };

/** `A_Contato_DTO`. `cidade_id` é o código IBGE de 7 dígitos (🟡 a validar em homologação). */
export type FnrhContato = {
  email?: string;
  telefone?: string;
  cep?: string;
  logradouro?: string;
  numero?: string;
  complemento?: string;
  bairro?: string;
  PaisResidencia_id: string;
  cidade_id?: number;
  estado_id?: string;
};

/**
 * `A_PessoaBase_DTO`: dados pessoais montados da ficha (§5.4.4). Raça e deficiência só quando
 * declaradas; sem documento próprio só o menor que vai com o documento do responsável.
 */
export type FnrhPessoa = {
  nome: string;
  nome_social?: string;
  PaisNacionalidade_id: string;
  genero_id: string;
  data_nascimento: string;
  raca_id?: string;
  deficiencia_id?: string;
  tipo_deficiencia_id?: string;
  documento_id?: FnrhDocumento;
  contato: FnrhContato;
};

/** A 5B só registra hóspedes que já entraram (ou já saíram): §5.3.3. */
export type FnrhSituacaoHospede = 'CHECKIN_REALIZADO' | 'CHECKOUT_REALIZADO';

/** Origem da reserva: sem endpoint de domínio no swagger, fica como constante (§5.4.1). */
export const FNRH_ORIGENS_RESERVA = ['MEIOHOSPEDAGEM', 'OTA'] as const;
export type FnrhOrigemReserva = (typeof FNRH_ORIGENS_RESERVA)[number];

/** `A_Ficha_DTO`. */
export type FnrhDadosFicha = { motivo_viagem_id: string; meio_transporte_id: string };

/** `DadosHospede`: um hóspede dentro do `POST /hospedagem/registrar`. */
export type FnrhDadosHospede = {
  is_principal: boolean;
  situacao_hospede: FnrhSituacaoHospede;
  check_in_em: string;
  /** Só com `CHECKOUT_REALIZADO`. */
  check_out_em?: string;
  dados_pessoais: FnrhPessoa;
  /** Documento do responsável, para o menor. */
  responsavel?: FnrhDocumento;
  dados_ficha: FnrhDadosFicha;
};

/** `A_ReservaCreate_DTO`. `numero_reserva` é o código da reserva no Phzm (único por hotel). */
export type FnrhReservaBody = {
  numero_reserva: string;
  numero_reserva_ota?: string;
  data_entrada: string;
  data_saida: string;
  quantidade_hospede_adulto: number;
  quantidade_hospede_menor: number;
  origem_reserva_id: FnrhOrigemReserva;
};

/** `HospedagemCompleta_ValidRequest`: a reserva inteira com todos os hóspedes enviados. */
export type RegisterBody = { reserva: FnrhReservaBody; dados_hospede: FnrhDadosHospede[] };

/**
 * Acompanhante incluído depois do registro (`ADD_GUEST`): os mesmos dados de um hóspede do
 * registro, sem `is_principal` (sempre falso).
 */
export type AddGuestBody = Omit<FnrhDadosHospede, 'is_principal'>;

export type FnrhRegisteredGuest = {
  hospedeId: string;
  /** Número do documento como o governo guardou; `null` quando a resposta não trouxe. */
  numeroDocumento: string | null;
  isPrincipal: boolean;
};

export type FnrhReservationGuest = { hospedeId: string; numeroDocumento: string | null };

/**
 * Pré-check-in feito pelo hóspede no gov.br e ainda sem reserva (`GET /hospedes/pre-checkins`
 * mais `GET /hospedes/{id}`). Strings vazias do governo viram `null`. Raça e deficiência vêm na
 * resposta, mas a importação as descarta (§5.3.6).
 */
export type FnrhPrecheckin = {
  hospedeId: string;
  nome: string;
  nomeSocial: string | null;
  nacionalidade: string | null;
  genero: string | null;
  dataNascimento: string | null;
  documento: { tipo: string; numero: string } | null;
  contato: {
    email: string | null;
    telefone: string | null;
    cep: string | null;
    logradouro: string | null;
    numero: string | null;
    complemento: string | null;
    bairro: string | null;
    paisResidencia: string | null;
    cidadeId: number | null;
    uf: string | null;
  };
  raca: string | null;
  deficiencia: string | null;
  tipoDeficiencia: string | null;
};

export interface FnrhClient {
  listDomain(cred: FnrhCredential, name: FnrhDomainName): Promise<{ id: string; label: string }[]>;
  /** Chamada só de leitura que exige a credencial do estabelecimento (conectar e "Testar"). */
  testAccess(cred: FnrhCredential): Promise<void>;
  registerStay(
    cred: FnrhCredential,
    body: RegisterBody,
  ): Promise<{ reservaId: string; hospedes: FnrhRegisteredGuest[] }>;
  /** Reserva já registrada com este `numero_reserva` (tratamento do `CONFLICT`). */
  findReservation(
    cred: FnrhCredential,
    numeroReserva: string,
  ): Promise<{ reservaId: string } | null>;
  /**
   * Inclui um acompanhante numa reserva já registrada. Devolve o id do hóspede no governo (o
   * check-in dele é o `checkinGuest` seguinte, se preciso).
   */
  addGuest(
    cred: FnrhCredential,
    reservaId: string,
    body: AddGuestBody,
  ): Promise<{ hospedeId: string }>;
  listReservationGuests(cred: FnrhCredential, reservaId: string): Promise<FnrhReservationGuest[]>;
  checkinGuest(cred: FnrhCredential, hospedeId: string, at: Date): Promise<void>;
  checkoutGuest(cred: FnrhCredential, hospedeId: string, at: Date): Promise<void>;
  listPrecheckins(
    cred: FnrhCredential,
    q: { from: LocalDate; to: LocalDate; linked: false },
  ): Promise<FnrhPrecheckin[]>;
}

export type FnrhErrorCode =
  'UNAUTHORIZED' | 'BAD_REQUEST' | 'NOT_FOUND' | 'CONFLICT' | 'UNAVAILABLE';

/**
 * Falha do governo. `detail` (e a mensagem) é só um código curto, nunca o texto do governo nem
 * o corpo enviado: `FNRH_400` ou `FNRH_400_<campo>` (campo da lista fechada `FNRH_FIELDS`) na
 * validação, `FNRH_<status>` no resto, `FNRH_NETWORK` para rede ou tempo esgotado (status 0) e
 * `FNRH_INVALID_RESPONSE` para resposta fora do formato. Pode ir para `last_error`, audit e Sentry.
 */
export class FnrhError extends Error {
  readonly code: FnrhErrorCode;
  readonly status: number;
  readonly detail: string;

  constructor(code: FnrhErrorCode, status: number, detail: string) {
    super(detail);
    this.name = 'FnrhError';
    this.code = code;
    this.status = status;
    this.detail = detail;
  }
}

/** Mapa do HTTP para o código (como o `codeFor` do Mercado Pago, mais o 409). */
export function fnrhCodeFor(status: number): FnrhErrorCode {
  if (status === 401 || status === 403) return 'UNAUTHORIZED';
  if (status === 404) return 'NOT_FOUND';
  if (status === 409) return 'CONFLICT';
  if (status === 0 || status === 429 || status >= 500) return 'UNAVAILABLE';
  return 'BAD_REQUEST';
}
