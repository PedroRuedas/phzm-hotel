/**
 * Telas da FNRH (spec Fase 5B §5.3.4): o cartão "Ficha no governo (FNRH)" da ficha da reserva e
 * o bloco "Fichas do governo" da tela Hoje. Só leitura, em `withTenant`, passa com o hotel
 * suspenso.
 *
 * Nada aqui decifra documento nem devolve CPF ou corpo enviado: a tela mostra o primeiro nome, o
 * status em palavras ("Na fila", "Parada: falta a ficha de Ana", "Erro: o governo recusou o
 * número do documento") e a data do último envio.
 */
import { z } from 'zod';

import type {
  FnrhOperation,
  FnrhSubmissionStatus,
  ReservationStatus,
} from '@/generated/prisma/enums';
import { guestCapacity, reservationGuests } from '@/modules/guests/reservation-guests';
import { NotFoundError } from '@/server/auth/errors';
import { can } from '@/server/auth/permissions';
import { requireMembership } from '@/server/auth/session';
import { withTenant } from '@/server/db/tenant';

import { FNRH_FIELDS, type FnrhField } from './api/fields';
import { fnrhAvailable } from './api/get-client';
import { FICHA_INCOMPLETA, fnrhBlockReason, loadReadiness } from './enqueue';

export const FNRH_SENT_TEXT = 'Enviada';
export const FNRH_SENT_CHANGED_TEXT = 'Enviada. Mudanças depois do envio não vão ao governo.';
export const FNRH_QUEUED_TEXT = 'Na fila';
export const FNRH_CHECKOUT_QUEUED_TEXT = 'Saída na fila';
export const FNRH_INCOMPLETE_TEXT = 'Parada: ficha incompleta';
export const FNRH_NO_CONNECTION_TEXT = 'Parada: sem conexão com a FNRH';
export const FNRH_REFUSED_TEXT = 'Parada: o governo recusou a chave da FNRH';
export const FNRH_CANCELLED_TEXT = 'Não enviada: marcada para não enviar';
export const FNRH_EXCLUDED_TEXT = 'Não vai ao governo';
export const FNRH_NOT_YET_TEXT = 'Ainda não enviada';
export const FNRH_CONNECT_HINT = 'Conecte a FNRH em Configurações para enviar sozinho';
export const FNRH_RECONNECT_HINT =
  'O governo recusou a chave da FNRH: os envios estão parados até conectar de novo em Configurações.';

/** Cada campo do governo em palavras, já com o artigo ("o número do documento"). */
const FIELD_WORDS: Record<FnrhField, string> = {
  reserva: 'a reserva',
  dados_hospede: 'os dados do hóspede',
  numero_reserva: 'o número da reserva',
  numero_reserva_ota: 'o número da reserva no site de reservas',
  data_entrada: 'a data de entrada',
  data_saida: 'a data de saída',
  quantidade_hospede_adulto: 'o número de adultos',
  quantidade_hospede_menor: 'o número de crianças',
  origem_reserva_id: 'a origem da reserva',
  is_principal: 'o hóspede principal',
  situacao_hospede: 'a situação do hóspede',
  check_in_em: 'a hora do check-in',
  check_out_em: 'a hora do check-out',
  dados_pessoais: 'os dados pessoais',
  responsavel: 'o responsável pelo menor',
  dados_ficha: 'os dados da ficha',
  pessoa: 'os dados da pessoa',
  nome: 'o nome',
  nome_social: 'o nome social',
  PaisNacionalidade_id: 'a nacionalidade',
  genero_id: 'o gênero',
  GeneroDescricao: 'o gênero',
  data_nascimento: 'a data de nascimento',
  raca_id: 'a raça ou cor',
  deficiencia_id: 'a deficiência',
  tipo_deficiencia_id: 'o tipo de deficiência',
  documento_id: 'o documento',
  contato: 'o contato',
  numero_documento: 'o número do documento',
  tipo_documento_id: 'o tipo de documento',
  email: 'o e-mail',
  telefone: 'o telefone',
  cep: 'o CEP',
  logradouro: 'a rua',
  numero: 'o número do endereço',
  complemento: 'o complemento',
  bairro: 'o bairro',
  PaisResidencia_id: 'o país onde mora',
  cidade_id: 'a cidade',
  estado_id: 'o estado',
  motivo_viagem_id: 'o motivo da viagem',
  meio_transporte_id: 'o meio de transporte',
  pessoa_id: 'o hóspede',
  situacao_hospede_id: 'a situação do hóspede',
  checkin_em: 'a hora do check-in',
  checkout_em: 'a hora do check-out',
  fnrh: 'a ficha',
  responsavel_id: 'o responsável pelo menor',
  data_hora: 'a data e a hora',
};

const KNOWN_FIELDS: ReadonlySet<string> = new Set(FNRH_FIELDS);

/**
 * O erro gravado (`last_error`) em palavras. `FNRH_400_<campo>` diz o campo recusado; outro 400,
 * "a ficha"; o resto (o governo fora do ar até desistir), que as tentativas acabaram.
 */
export function fnrhErrorText(code: string | null): string {
  if (code?.startsWith('FNRH_400')) {
    const field = code.slice('FNRH_400_'.length);
    const words = KNOWN_FIELDS.has(field) ? FIELD_WORDS[field as FnrhField] : 'a ficha';
    return `Erro: o governo recusou ${words}`;
  }
  return 'Erro: o envio não deu certo depois de várias tentativas';
}

/** "Faltam 2 acompanhantes na ficha"; um só no singular. */
export function missingCompanionsText(count: number): string {
  return count === 1 ? 'Falta 1 acompanhante na ficha' : `Faltam ${count} acompanhantes na ficha`;
}

interface Row {
  id: string;
  operation: FnrhOperation;
  guestId: string | null;
  status: FnrhSubmissionStatus;
  lastError: string | null;
  sentAt: Date | null;
}

/** O status de uma linha em palavras. `ready`: o hóspede da linha tem a ficha pronta. */
function rowText(row: Row, ready: boolean, blockReason: string | null): string {
  switch (row.status) {
    case 'PENDING':
    case 'PROCESSING':
      return row.operation === 'CHECKOUT' ? FNRH_CHECKOUT_QUEUED_TEXT : FNRH_QUEUED_TEXT;
    case 'SENT':
      return FNRH_SENT_TEXT;
    case 'FAILED':
      return fnrhErrorText(row.lastError);
    case 'CANCELLED':
      return FNRH_CANCELLED_TEXT;
    case 'BLOCKED':
      if (row.lastError === 'SEM_CONEXAO') return FNRH_NO_CONNECTION_TEXT;
      if (row.lastError === 'CONEXAO_RECUSADA') return FNRH_REFUSED_TEXT;
      // Parada pela ficha: quem está pronto vê de quem é a ficha que falta.
      if (row.lastError === FICHA_INCOMPLETA && ready && blockReason) return blockReason;
      return FNRH_INCOMPLETE_TEXT;
  }
}

/**
 * Gravações que mudam o que vai no corpo do envio (o governo não recebe mudanças depois do envio,
 * §5.3.3): a ficha e os dados sensíveis (raça e deficiência).
 */
const FICHA_CHANGES = [
  'guest.ficha_updated',
  'guest.sensitive_updated',
  'guest.precheckin_submitted',
  'guest.fnrh_precheckin_imported',
] as const;

const PRECHECKIN_SUBMITTED = 'guest.precheckin_submitted';

function changedFields(fields: unknown): boolean {
  return Array.isArray(fields) && fields.length > 0;
}

/**
 * Os hóspedes que uma gravação de `FICHA_CHANGES` mudou de fato. O `guest.precheckin_submitted`
 * fica sempre no principal (`entityId`), com os campos de cada hóspede em `guests[].fields`: só
 * conta quem tem campo mudado. Nos outros, o `entityId`, a menos que `fields` venha vazio (o
 * `guest.sensitive_updated` do balcão grava mesmo sem mudança).
 */
function guestsChangedBy(change: {
  action: string;
  entityId: string | null;
  metadata: unknown;
}): string[] {
  const meta = (change.metadata ?? {}) as Record<string, unknown>;
  if (change.action === PRECHECKIN_SUBMITTED) {
    if (!Array.isArray(meta.guests)) {
      return change.entityId && changedFields(meta.fields) ? [change.entityId] : [];
    }
    return (meta.guests as unknown[]).flatMap((g) => {
      const entry = (g ?? {}) as Record<string, unknown>;
      return typeof entry.guestId === 'string' && changedFields(entry.fields)
        ? [entry.guestId]
        : [];
    });
  }
  if (!change.entityId) return [];
  if (Array.isArray(meta.fields) && meta.fields.length === 0) return [];
  return [change.entityId];
}

const UNSENT: ReadonlySet<FnrhSubmissionStatus> = new Set(['PENDING', 'BLOCKED', 'FAILED']);
const LIVE: ReadonlySet<ReservationStatus> = new Set(['CHECKED_IN', 'CHECKED_OUT']);

function latest(...dates: (Date | null | undefined)[]): Date | null {
  let out: Date | null = null;
  for (const d of dates) if (d && (!out || d > out)) out = d;
  return out;
}

function firstNameOf(name: string): string {
  return name.trim().split(/\s+/)[0] ?? '';
}

export interface FnrhCardSubmission {
  id: string;
  operation: FnrhOperation;
  status: FnrhSubmissionStatus;
}

export interface FnrhCardGuest {
  guestId: string;
  firstName: string;
  isPrimary: boolean;
  statusText: string;
  /** Último envio que levou este hóspede ao governo (registro, inclusão ou saída). */
  lastSentAt: Date | null;
  excluded: boolean;
  /** "Não enviar este hóspede ao governo": acompanhante que ainda não foi (nem está indo). */
  canExclude: boolean;
  /** Inclusão (`ADD_GUEST`) ou saída (`CHECKOUT`) deste hóspede ainda não enviada. */
  submission: FnrhCardSubmission | null;
}

export interface ReservationFnrhView {
  /** Há FNRH neste servidor (`FNRH_BASE_URL` ou o fake). */
  available: boolean;
  connection: 'NONE' | 'CONNECTED' | 'NEEDS_RECONNECT';
  connected: boolean;
  /** Pode abrir Configurações → Ficha do governo (`settings.manage`). */
  canConfigure: boolean;
  /** Pode marcar "Não enviar" (`reservations.write`). */
  canWrite: boolean;
  /** "Enviar ao governo" mudaria algo: conectado, depois do check-in e com algo a criar ou reativar. */
  canSubmit: boolean;
  /** O registro da reserva (manda todos os hóspedes de uma vez). */
  register: (FnrhCardSubmission & { statusText: string }) | null;
  guests: FnrhCardGuest[];
  /** Menos hóspedes cadastrados que adultos + crianças (não trava o envio). */
  missingCompanions: number;
  /** Já existe alguma linha na fila (o cartão aparece mesmo sem FNRH no servidor). */
  hasSubmissions: boolean;
}

/**
 * O cartão FNRH da reserva `reservationId` (`frontdesk.operate`, passa com o hotel suspenso: é
 * só leitura). Id malformado ou de outro hotel: `NotFoundError`.
 */
export async function reservationFnrh(
  headers: Headers,
  slug: string,
  reservationId: string,
): Promise<ReservationFnrhView> {
  const { tenantId, role } = await requireMembership(headers, slug, 'frontdesk.operate', {
    allowWhenSuspended: true,
  });
  if (!z.uuid().safeParse(reservationId).success) throw new NotFoundError();
  return withTenant(tenantId, async (tx) => {
    const reservation = await tx.reservation.findFirst({
      where: { tenantId, id: reservationId },
      select: {
        status: true,
        createdAt: true,
        travelReason: true,
        transportMode: true,
        stays: { orderBy: { checkIn: 'asc' }, take: 1, select: { checkIn: true } },
      },
    });
    if (!reservation) throw new NotFoundError();
    const connectionRow = await tx.fnrhConnection.findFirst({
      where: { tenantId },
      select: { status: true },
    });
    const rows: Row[] = await tx.fnrhSubmission.findMany({
      where: { tenantId, reservationId },
      orderBy: { createdAt: 'asc' },
      select: {
        id: true,
        operation: true,
        guestId: true,
        status: true,
        lastError: true,
        sentAt: true,
      },
    });
    const links = await reservationGuests(tx, tenantId, reservationId);
    const { ready, names } = await loadReadiness(tx, tenantId, links, reservation);
    const capacity = await guestCapacity(tx, tenantId, reservationId);

    const register = rows.find((r) => r.operation === 'REGISTER') ?? null;
    const rowOf = (operation: FnrhOperation, guestId: string) =>
      rows.find((r) => r.operation === operation && r.guestId === guestId) ?? null;
    const blockReason = fnrhBlockReason(
      links.map((l) => ({
        name: names.get(l.guestId) ?? '',
        excluded: l.fnrhExcludedAt !== null,
        ready: ready.get(l.guestId) ?? false,
      })),
    );

    // Quando cada hóspede entrou no governo (registro ou inclusão), para saber se a ficha mudou
    // depois: só a data das gravações de ficha no audit, nunca os valores.
    const inclusion = new Map<string, Date>();
    for (const l of links) {
      const add = rowOf('ADD_GUEST', l.guestId);
      const at =
        add?.status === 'SENT'
          ? add.sentAt
          : l.fnrhHospedeId && register?.status === 'SENT'
            ? register.sentAt
            : null;
      if (at) inclusion.set(l.guestId, at);
    }
    const changedAfter = new Set<string>();
    if (inclusion.size > 0) {
      const since = new Date(Math.min(...[...inclusion.values()].map((d) => d.getTime())));
      // O pré-check-in grava no principal o que mudou de todos: a busca vai pelos hóspedes da
      // reserva e quem mudou sai do `metadata` (só nomes de campos, nunca valores).
      const changes = await tx.auditLog.findMany({
        where: {
          tenantId,
          entity: 'guest',
          entityId: { in: links.map((l) => l.guestId) },
          action: { in: [...FICHA_CHANGES] },
          createdAt: { gt: since },
        },
        select: { action: true, entityId: true, metadata: true, createdAt: true },
      });
      for (const c of changes) {
        for (const guestId of guestsChangedBy(c)) {
          const at = inclusion.get(guestId);
          if (at && c.createdAt > at) changedAfter.add(guestId);
        }
      }
    }

    const canWrite = can(role, 'reservations.write');
    const guests = links.map((l): FnrhCardGuest => {
      const excluded = l.fnrhExcludedAt !== null;
      const add = rowOf('ADD_GUEST', l.guestId);
      const out = rowOf('CHECKOUT', l.guestId);
      const inGovernment = l.fnrhHospedeId !== null || add?.status === 'SENT';
      const guestReady = ready.get(l.guestId) ?? false;
      let statusText: string;
      if (excluded) {
        statusText = FNRH_EXCLUDED_TEXT;
      } else if (inGovernment) {
        statusText =
          out && UNSENT.has(out.status)
            ? rowText(out, guestReady, blockReason)
            : out?.status === 'PROCESSING'
              ? FNRH_CHECKOUT_QUEUED_TEXT
              : changedAfter.has(l.guestId)
                ? FNRH_SENT_CHANGED_TEXT
                : FNRH_SENT_TEXT;
      } else {
        const control = add ?? (register && register.status !== 'SENT' ? register : null);
        statusText = control ? rowText(control, guestReady, blockReason) : FNRH_NOT_YET_TEXT;
      }
      const pendingOwn = [add, out].find((r) => r && UNSENT.has(r.status)) ?? null;
      // O `REGISTER` em `PROCESSING` já leva este hóspede no corpo montado pelo job.
      const inFlight =
        add?.status === 'PROCESSING' || add?.status === 'SENT' || register?.status === 'PROCESSING';
      return {
        guestId: l.guestId,
        firstName: firstNameOf(names.get(l.guestId) ?? ''),
        isPrimary: l.isPrimary,
        statusText,
        lastSentAt: inGovernment
          ? latest(inclusion.get(l.guestId), out?.status === 'SENT' ? out.sentAt : null)
          : null,
        excluded,
        canExclude: canWrite && !l.isPrimary && !excluded && !inGovernment && !inFlight,
        submission: pendingOwn
          ? { id: pendingOwn.id, operation: pendingOwn.operation, status: pendingOwn.status }
          : null,
      };
    });

    const connection = connectionRow ? connectionRow.status : 'NONE';
    const connected = connection === 'CONNECTED';
    const dormant = (r: Row | null) => r?.status === 'FAILED' || r?.status === 'CANCELLED';
    const somethingToSend =
      !register ||
      dormant(register) ||
      rows.some((r) => r.operation !== 'REGISTER' && dormant(r)) ||
      (register.status === 'SENT' &&
        links.some(
          (l) =>
            l.fnrhExcludedAt === null && l.fnrhHospedeId === null && !rowOf('ADD_GUEST', l.guestId),
        ));

    return {
      available: fnrhAvailable(),
      connection,
      connected,
      canConfigure: can(role, 'settings.manage'),
      canWrite,
      canSubmit: connected && LIVE.has(reservation.status) && somethingToSend,
      register: register
        ? {
            id: register.id,
            operation: register.operation,
            status: register.status,
            statusText: rowText(register, true, blockReason),
          }
        : null,
      guests,
      missingCompanions: Math.max(0, capacity - links.length),
      hasSubmissions: rows.length > 0,
    };
  });
}

export interface FnrhAlerts {
  blocked: number;
  failed: number;
  /** As reservas com envio parado ou com erro (as mais antigas primeiro). */
  reservations: { code: string; guestName: string }[];
  /** O governo recusou a chave: tudo para até conectar de novo. */
  needsReconnect: boolean;
}

/** Uma tela Hoje lista no máximo isto (o resto aparece na contagem). */
const MAX_ALERT_RESERVATIONS = 20;

/**
 * "Fichas do governo" da tela Hoje (`reservations.write`, como os outros alertas; passa com o
 * hotel suspenso): contagens de `BLOCKED` e `FAILED`, as reservas e a conexão recusada.
 */
export async function fnrhAlerts(headers: Headers, slug: string): Promise<FnrhAlerts> {
  const { tenantId } = await requireMembership(headers, slug, 'reservations.write', {
    allowWhenSuspended: true,
  });
  return withTenant(tenantId, async (tx) => {
    const [blocked, failed, connection, rows] = await Promise.all([
      tx.fnrhSubmission.count({ where: { tenantId, status: 'BLOCKED' } }),
      tx.fnrhSubmission.count({ where: { tenantId, status: 'FAILED' } }),
      tx.fnrhConnection.findFirst({ where: { tenantId }, select: { status: true } }),
      tx.fnrhSubmission.findMany({
        where: { tenantId, status: { in: ['BLOCKED', 'FAILED'] } },
        distinct: ['reservationId'],
        orderBy: [{ reservationId: 'asc' }, { createdAt: 'asc' }],
        select: {
          createdAt: true,
          reservation: { select: { code: true, guest: { select: { name: true } } } },
        },
      }),
    ]);
    return {
      blocked,
      failed,
      needsReconnect: connection?.status === 'NEEDS_RECONNECT',
      reservations: rows
        .sort((a, b) => a.createdAt.getTime() - b.createdAt.getTime())
        .slice(0, MAX_ALERT_RESERVATIONS)
        .map((r) => ({ code: r.reservation.code, guestName: r.reservation.guest.name })),
    };
  });
}
