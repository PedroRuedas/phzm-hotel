/**
 * Montagem do corpo enviado à FNRH (spec Fase 5B §5.3.3 "Corpo do REGISTER" e §5.4.4). Tudo puro:
 * recebe os valores já abertos (quem lê o banco e decifra é o job, Task 22) e devolve o JSON no
 * formato do swagger (`HospedagemCompleta_ValidRequest`, `DadosHospede`, `A_PessoaBase_DTO`).
 *
 * - Documento só com letras e números (CPF só dígitos); a API aceita só CPF e passaporte, então
 *   outro tipo (RG, CNH, DNI...) não vai em `documento_id`. CPF tem preferência sobre passaporte.
 * - Raça e deficiência só quando declaradas: sem declaração, as chaves nem aparecem.
 * - Campo de texto vazio não vai (o governo recebe a chave ausente, não `""`).
 * - `cidade_id` (número IBGE de 7 dígitos) e `estado_id` só para quem mora no Brasil.
 * - Menor de 18 anos na entrada vai com o documento do responsável em `responsavel` (o
 *   `guardianDocumentFor` decide o tipo).
 * - Datas e horas dos eventos vêm das colunas gravadas no check-in e no check-out, nunca do
 *   relógio: o envio pode sair dias depois.
 *
 * Faltar um dado obrigatório é defeito de quem chamou (o `fnrhReady` barra antes): lança
 * `FnrhPayloadError` com o nome do campo da API (nunca o valor), que cabe em `last_error`.
 */
import type { ReservationChannel, ReservationStatus } from '@/generated/prisma/enums';
import { startOfDayIn, type LocalDate } from '@/lib/dates';
import { isMinorOn } from '@/modules/guests/ficha-rules';
import type { GuardianDocument } from '@/modules/guests/guardian-document';
import { isValidCpf, normalizeCpf } from '@/modules/payments/cpf';

import type {
  AddGuestBody,
  FnrhContato,
  FnrhDadosFicha,
  FnrhDadosHospede,
  FnrhDocumento,
  FnrhOrigemReserva,
  FnrhPessoa,
  FnrhReservaBody,
  RegisterBody,
} from './api/client';

/** Ficha de um hóspede, em claro. O carregamento e a decifragem ficam no job (Task 22). */
export interface FnrhGuestInput {
  guestId: string;
  name: string;
  socialName?: string | null;
  birthDate: LocalDate;
  /** Código oficial (`pessoas/generos`). */
  gender: string;
  cpf: string | null;
  documentType: string | null;
  documentNumber: string | null;
  /** ISO 3166-1 alfa-2. */
  nationalityCountry: string | null;
  residenceCountry: string | null;
  /** Código IBGE do município, 7 dígitos. */
  cityCode: string | null;
  uf: string | null;
  street: string | null;
  number: string | null;
  complement?: string | null;
  district: string | null;
  zip: string | null;
  email: string | null;
  /** E.164, como a ficha grava. */
  phone: string | null;
  guardianDocument: string | null;
}

/** Dados sensíveis abertos (códigos de `pessoas/racas`, `opcao_deficiencia`, `tipos_deficiencia`). */
export interface FnrhSensitiveInput {
  race: string | null;
  disability: string | null;
  disabilityType: string | null;
}

export interface FnrhRegisterReservation {
  code: string;
  channel: ReservationChannel;
  stays: { checkIn: LocalDate; checkOut: LocalDate }[];
  /** Hora gravada no check-in (ou `eventTimeFallback` para reserva anterior à coluna). */
  checkedInAt: Date;
  checkedOutAt: Date | null;
  travelReason: string | null;
  transportMode: string | null;
  status: ReservationStatus;
}

/** Um hóspede enviado: a pessoa já montada e o que decide menor e responsável. */
export interface FnrhRegisterGuest {
  isPrimary: boolean;
  pessoa: FnrhPessoa;
  birthDate: LocalDate;
  /** Só vai quando o hóspede é menor na data de entrada. */
  guardian?: GuardianDocument | null;
}

/** Dado obrigatório ausente. A mensagem é `FNRH_PAYLOAD_<campo da API>`, sem valor nenhum. */
export class FnrhPayloadError extends Error {
  readonly field: string;

  constructor(field: string) {
    super(`FNRH_PAYLOAD_${field}`);
    this.name = 'FnrhPayloadError';
    this.field = field;
  }
}

/** Canais que vêm de uma OTA (§5.3.3); o resto é venda do próprio meio de hospedagem. */
const OTA_CHANNELS: ReadonlySet<ReservationChannel> = new Set(['BOOKING', 'AIRBNB']);

function filled(value: string | null | undefined): string | null {
  const v = value?.trim();
  return v ? v : null;
}

function required(value: string | null | undefined, field: string): string {
  const v = filled(value);
  if (!v) throw new FnrhPayloadError(field);
  return v;
}

function passportNumber(raw: string): string {
  return raw.toUpperCase().replace(/[^A-Z0-9]/g, '');
}

/** CPF válido; senão passaporte com número; senão nada (o governo não aceita outro tipo). */
function documentOf(guest: FnrhGuestInput): FnrhDocumento | null {
  if (guest.cpf && isValidCpf(guest.cpf)) {
    return { numero_documento: normalizeCpf(guest.cpf), tipo_documento_id: 'CPF' };
  }
  if (guest.documentType === 'PASSAPORTE' && guest.documentNumber) {
    const numero = passportNumber(guest.documentNumber);
    if (numero) return { numero_documento: numero, tipo_documento_id: 'PASSAPORTE' };
  }
  return null;
}

function contatoOf(guest: FnrhGuestInput): FnrhContato {
  const residence = required(guest.residenceCountry, 'PaisResidencia_id');
  const contato: FnrhContato = { PaisResidencia_id: residence };
  const email = filled(guest.email);
  const telefone = filled(guest.phone);
  const zip = filled(guest.zip)?.replace(/\D/g, '');
  const logradouro = filled(guest.street);
  const numero = filled(guest.number);
  const complemento = filled(guest.complement);
  const bairro = filled(guest.district);
  if (email) contato.email = email;
  if (telefone) contato.telefone = telefone;
  if (zip) contato.cep = zip;
  if (logradouro) contato.logradouro = logradouro;
  if (numero) contato.numero = numero;
  if (complemento) contato.complemento = complemento;
  if (bairro) contato.bairro = bairro;
  if (residence === 'BR') {
    const city = filled(guest.cityCode);
    if (!city || !/^\d{7}$/.test(city)) throw new FnrhPayloadError('cidade_id');
    contato.cidade_id = Number(city);
    contato.estado_id = required(guest.uf, 'estado_id');
  }
  return contato;
}

/**
 * `A_PessoaBase_DTO` a partir da ficha (§5.4.4). O documento do responsável pelo menor não é
 * da pessoa: vai no hóspede (`responsavel`), montado por `buildRegisterBody`.
 */
export function toFnrhPessoa(
  guest: FnrhGuestInput,
  sensitive: FnrhSensitiveInput | null,
): FnrhPessoa {
  const pessoa: FnrhPessoa = {
    nome: required(guest.name, 'nome'),
    PaisNacionalidade_id: required(guest.nationalityCountry, 'PaisNacionalidade_id'),
    genero_id: required(guest.gender, 'genero_id'),
    data_nascimento: required(guest.birthDate, 'data_nascimento'),
    contato: contatoOf(guest),
  };
  const socialName = filled(guest.socialName);
  if (socialName) pessoa.nome_social = socialName;
  const race = filled(sensitive?.race);
  const disability = filled(sensitive?.disability);
  const disabilityType = filled(sensitive?.disabilityType);
  if (race) pessoa.raca_id = race;
  if (disability) pessoa.deficiencia_id = disability;
  if (disabilityType) pessoa.tipo_deficiencia_id = disabilityType;
  const documento = documentOf(guest);
  if (documento) pessoa.documento_id = documento;
  return pessoa;
}

function stayBounds(stays: FnrhRegisterReservation['stays']): {
  entrada: LocalDate;
  saida: LocalDate;
} {
  const [first, ...rest] = stays;
  if (!first) throw new FnrhPayloadError('data_entrada');
  let entrada = first.checkIn;
  let saida = first.checkOut;
  for (const s of rest) {
    if (s.checkIn < entrada) entrada = s.checkIn;
    if (s.checkOut > saida) saida = s.checkOut;
  }
  return { entrada, saida };
}

/** Situação e horas comuns a todos os hóspedes da reserva. */
function eventOf(
  reservation: FnrhRegisterReservation,
): Pick<FnrhDadosHospede, 'situacao_hospede' | 'check_in_em' | 'check_out_em'> {
  const checkIn = reservation.checkedInAt.toISOString();
  if (reservation.checkedOutAt) {
    return {
      situacao_hospede: 'CHECKOUT_REALIZADO',
      check_in_em: checkIn,
      check_out_em: reservation.checkedOutAt.toISOString(),
    };
  }
  // Saiu sem a hora gravada: quem carrega preenche com `eventTimeFallback` (data e horário de
  // saída do hotel). Mandar CHECKIN_REALIZADO para quem já saiu seria informar errado.
  if (reservation.status === 'CHECKED_OUT') throw new FnrhPayloadError('check_out_em');
  if (reservation.status !== 'CHECKED_IN') throw new FnrhPayloadError('situacao_hospede');
  return { situacao_hospede: 'CHECKIN_REALIZADO', check_in_em: checkIn };
}

function fichaOf(reservation: FnrhRegisterReservation): FnrhDadosFicha {
  return {
    motivo_viagem_id: required(reservation.travelReason, 'motivo_viagem_id'),
    meio_transporte_id: required(reservation.transportMode, 'meio_transporte_id'),
  };
}

function responsavelOf(guardian: GuardianDocument): FnrhDocumento {
  return { numero_documento: guardian.documentNumber, tipo_documento_id: guardian.documentType };
}

/** Um `DadosHospede` sem `is_principal` (é o corpo do `ADD_GUEST`). */
function hospedeOf(
  guest: Omit<FnrhRegisterGuest, 'isPrimary'>,
  event: ReturnType<typeof eventOf>,
  ficha: FnrhDadosFicha,
  entrada: LocalDate,
): AddGuestBody {
  const body: AddGuestBody = { ...event, dados_pessoais: guest.pessoa, dados_ficha: ficha };
  if (guest.guardian && isMinorOn(guest.birthDate, entrada)) {
    body.responsavel = responsavelOf(guest.guardian);
  }
  return body;
}

/**
 * Corpo do `POST /hospedagem/registrar`: a reserva inteira com os hóspedes enviados (os
 * excluídos pela recepção já ficaram de fora). Contagens de adultos e menores saem desses
 * hóspedes, pela idade na data de entrada.
 */
export function buildRegisterBody(
  reservation: FnrhRegisterReservation,
  guests: FnrhRegisterGuest[],
): RegisterBody {
  if (guests.length === 0) throw new FnrhPayloadError('dados_hospede');
  const { entrada, saida } = stayBounds(reservation.stays);
  const event = eventOf(reservation);
  const ficha = fichaOf(reservation);
  const minors = guests.filter((g) => isMinorOn(g.birthDate, entrada)).length;
  const origem: FnrhOrigemReserva = OTA_CHANNELS.has(reservation.channel)
    ? 'OTA'
    : 'MEIOHOSPEDAGEM';
  const reserva: FnrhReservaBody = {
    numero_reserva: required(reservation.code, 'numero_reserva'),
    data_entrada: entrada,
    data_saida: saida,
    quantidade_hospede_adulto: guests.length - minors,
    quantidade_hospede_menor: minors,
    origem_reserva_id: origem,
  };
  return {
    reserva,
    dados_hospede: guests.map(({ isPrimary, ...guest }) => ({
      is_principal: isPrimary,
      ...hospedeOf(guest, event, ficha, entrada),
    })),
  };
}

/** Corpo do `ADD_GUEST`: o acompanhante como iria no registro, sem `is_principal`. */
export function buildAddGuestBody(
  reservation: FnrhRegisterReservation,
  guest: Omit<FnrhRegisterGuest, 'isPrimary'>,
): AddGuestBody {
  const { entrada } = stayBounds(reservation.stays);
  return hospedeOf(guest, eventOf(reservation), fichaOf(reservation), entrada);
}

const TIME = /^([01]\d|2[0-3]):([0-5]\d)$/;

/**
 * Hora do evento para reserva sem a coluna gravada (check-in antes da migração da 5B): a data no
 * horário do hotel (`checkInTime`, ou `checkOutTime` para a saída), convertida para UTC.
 * Usa o deslocamento do fuso na meia-noite do dia; só erra num dia de troca de horário de verão,
 * que o Brasil não tem desde 2019.
 */
export function eventTimeFallback(checkIn: LocalDate, timezone: string, checkInTime: string): Date {
  const m = TIME.exec(checkInTime);
  if (!m) throw new RangeError('Horário inválido (esperado HH:mm)');
  const minutes = Number(m[1]) * 60 + Number(m[2]);
  return new Date(startOfDayIn(timezone, checkIn).getTime() + minutes * 60_000);
}
