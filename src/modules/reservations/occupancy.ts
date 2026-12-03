/**
 * Ocupação de quartos: a trava anti-overbooking (`room_occupancy` + EXCLUDE `no_overlap`)
 * vista pelo código. São helpers de baixo nível, chamados dentro da transação dos serviços
 * de reserva/bloqueio (Tarefas 9–12), que fazem a auditoria; aqui não se audita.
 *
 * Contrato de escrita (Tarefa 7): quarto e datas da ocupação são cópia dos do dono (FK de
 * 5 colunas para stay/block, ON UPDATE CASCADE). Então:
 * - `occupy` insere a ocupação com os valores do dono e recusa, com erro claro, valores
 *   diferentes dos gravados no dono (em vez de um P2003 cru);
 * - `reshape` altera o DONO (stay/block); a ocupação acompanha pelo cascade, e a EXCLUDE é
 *   reavaliada dentro dele;
 * - `release` só desliga `active` (as colunas da FK ficam iguais).
 *
 * `occupy` e `reshape` rodam num SAVEPOINT: um 23P01 desfaz só o savepoint e vira
 * `RoomUnavailableError`, sem abortar a transação do chamador.
 */
import { z } from 'zod';

import { fromDbDate, parseLocalDate, toDbDate, type LocalDate } from '@/lib/dates';
import { NotFoundError } from '@/server/auth/errors';
import { requireMembership } from '@/server/auth/session';
import { withTenant, type TenantTx } from '@/server/db/tenant';

import { isExclusionViolation } from './pg-errors';

export class RoomUnavailableError extends Error {
  readonly code = 'ROOM_UNAVAILABLE' as const;
  constructor(
    readonly roomId: string,
    readonly startDate: LocalDate,
    readonly endDate: LocalDate,
  ) {
    super('Quarto ocupado nessas datas.');
    this.name = 'RoomUnavailableError';
  }
}

/**
 * Erro de programação: `occupy` recebeu quarto/datas diferentes dos da estadia/bloqueio.
 * A ocupação é sempre cópia do dono; para mudar quarto ou datas, use `reshape`.
 */
export class OccupancyOwnerMismatchError extends Error {
  readonly code = 'OCCUPANCY_OWNER_MISMATCH' as const;
  constructor() {
    super('Quarto e datas da ocupação devem ser iguais aos da estadia ou do bloqueio.');
    this.name = 'OccupancyOwnerMismatchError';
  }
}

function isLocalDate(s: string): boolean {
  try {
    parseLocalDate(s);
    return true;
  } catch {
    return false;
  }
}

const localDate = z
  .string()
  .refine(isLocalDate, { message: 'Data inválida (use AAAA-MM-DD).' })
  .transform((s) => s as LocalDate);

const range = {
  roomId: z.uuid(),
  startDate: localDate,
  endDate: localDate,
};

const validRange = {
  message: 'A data final deve ser depois da inicial.',
  path: ['endDate'],
};

const occupyInput = z
  .discriminatedUnion('kind', [
    z.object({
      tenantId: z.uuid(),
      ...range,
      kind: z.literal('STAY'),
      stayId: z.uuid(),
      blockId: z.undefined().optional(),
    }),
    z.object({
      tenantId: z.uuid(),
      ...range,
      kind: z.literal('BLOCK'),
      blockId: z.uuid(),
      stayId: z.undefined().optional(),
    }),
  ])
  .refine((v) => v.endDate > v.startDate, validRange);

const occupancyRef = z.union([
  z.object({ tenantId: z.uuid(), stayId: z.uuid() }).strict(),
  z.object({ tenantId: z.uuid(), blockId: z.uuid() }).strict(),
]);

const reshapeTarget = z.object(range).refine((v) => v.endDate > v.startDate, validRange);

const availabilityArgs = z
  .object({
    tenantId: z.uuid(),
    roomTypeId: z.uuid().optional(),
    startDate: localDate,
    endDate: localDate,
  })
  .refine((v) => v.endDate > v.startDate, validRange);

export interface OccupyInput {
  tenantId: string;
  roomId: string;
  startDate: LocalDate;
  endDate: LocalDate;
  kind: 'STAY' | 'BLOCK';
  stayId?: string;
  blockId?: string;
}

/** Ocupação identificada pelo dono. `tenantId` explícito: todo filtro repete o tenant além da RLS. */
export type OccupancyRef =
  { tenantId: string; stayId: string } | { tenantId: string; blockId: string };

export interface ReshapeTarget {
  roomId: string;
  startDate: LocalDate;
  endDate: LocalDate;
}

export interface AvailableRoom {
  roomId: string;
  roomTypeId: string;
  name: string;
}

// Nome único por processo: savepoints aninhados ou repetidos na mesma transação nunca se
// confundem. É só um contador interno, nunca entrada do usuário.
let savepointSeq = 0;

async function inSavepoint<T>(tx: TenantTx, fn: () => Promise<T>): Promise<T> {
  savepointSeq = (savepointSeq + 1) % Number.MAX_SAFE_INTEGER;
  const name = `occupancy_sp_${savepointSeq}`;
  await tx.$executeRawUnsafe(`SAVEPOINT ${name}`);
  let result: T;
  try {
    result = await fn();
  } catch (error) {
    await tx.$executeRawUnsafe(`ROLLBACK TO SAVEPOINT ${name}`);
    await tx.$executeRawUnsafe(`RELEASE SAVEPOINT ${name}`);
    throw error;
  }
  await tx.$executeRawUnsafe(`RELEASE SAVEPOINT ${name}`);
  return result;
}

/**
 * Serializa, por quarto, quem grava ocupação ativa nele, até o fim da transação.
 *
 * Sem isso, duas inserções concorrentes que se sobrepõem podem se enxergar como "em
 * andamento" na checagem da EXCLUDE e esperar uma pela outra: o Postgres resolve com
 * 40P01 (deadlock) só depois de `deadlock_timeout` (1 s), e uma fila de dez disputas passa
 * do timeout de 5 s da transação interativa do Prisma (reproduzido no teste de 10
 * concorrentes). Com o lock, quem chega depois espera o primeiro terminar e então recebe
 * 23P01 limpo (ou consegue, se o primeiro desistiu).
 *
 * O lock é pego FORA do savepoint (um rollback do savepoint o soltaria antes da hora).
 * Quem grava em mais de um quarto na mesma transação deve chamar `lockRooms` antes com
 * todos os quartos: a ordenação dos ids evita deadlock entre dois desses chamadores.
 */
export async function lockRooms(tx: TenantTx, roomIds: readonly string[]): Promise<void> {
  for (const roomId of [...new Set(roomIds)].sort()) {
    await tx.$executeRaw`select pg_advisory_xact_lock(hashtextextended(${`room_occupancy:${roomId}`}::text, 0))`;
  }
}

/** Trava o quarto, roda `fn` num savepoint e traduz 23P01 em RoomUnavailableError. */
async function guarded(tx: TenantTx, target: ReshapeTarget, fn: () => Promise<void>) {
  await lockRooms(tx, [target.roomId]);
  try {
    await inSavepoint(tx, fn);
  } catch (error) {
    if (isExclusionViolation(error)) {
      throw new RoomUnavailableError(target.roomId, target.startDate, target.endDate);
    }
    throw error;
  }
}

async function loadOwner(
  tx: TenantTx,
  ref: { tenantId: string; stayId?: string | undefined; blockId?: string | undefined },
): Promise<ReshapeTarget> {
  if (ref.stayId) {
    const stay = await tx.stay.findFirst({
      where: { id: ref.stayId, tenantId: ref.tenantId },
      select: { roomId: true, checkIn: true, checkOut: true },
    });
    if (!stay) throw new NotFoundError();
    return {
      roomId: stay.roomId,
      startDate: fromDbDate(stay.checkIn),
      endDate: fromDbDate(stay.checkOut),
    };
  }
  const block = await tx.block.findFirst({
    where: { id: ref.blockId, tenantId: ref.tenantId },
    select: { roomId: true, startDate: true, endDate: true },
  });
  if (!block) throw new NotFoundError();
  return {
    roomId: block.roomId,
    startDate: fromDbDate(block.startDate),
    endDate: fromDbDate(block.endDate),
  };
}

/**
 * Cria a ocupação ativa da estadia ou do bloqueio. Quarto e datas informados precisam ser
 * iguais aos do dono (senão `OccupancyOwnerMismatchError`); dono inexistente ou de outro
 * hotel → `NotFoundError`; noites já ocupadas → `RoomUnavailableError`.
 */
export async function occupy(tx: TenantTx, rawInput: OccupyInput): Promise<void> {
  const input = occupyInput.parse(rawInput);
  const owner = await loadOwner(tx, input);
  if (
    owner.roomId !== input.roomId ||
    owner.startDate !== input.startDate ||
    owner.endDate !== input.endDate
  ) {
    throw new OccupancyOwnerMismatchError();
  }
  await guarded(tx, input, async () => {
    await tx.roomOccupancy.create({
      data: {
        tenantId: input.tenantId,
        roomId: input.roomId,
        startDate: toDbDate(input.startDate),
        endDate: toDbDate(input.endDate),
        kind: input.kind,
        stayId: input.kind === 'STAY' ? input.stayId : null,
        blockId: input.kind === 'BLOCK' ? input.blockId : null,
        active: true,
      },
      select: { id: true },
    });
  });
}

/**
 * Muda quarto e/ou datas de uma estadia ou bloqueio. Atualiza a linha do DONO; a ocupação
 * acompanha pelo ON UPDATE CASCADE e a EXCLUDE compara só com as OUTRAS linhas (a própria
 * é a que está mudando), então deslocar sobre as próprias noites funciona. Conflito →
 * `RoomUnavailableError`, com o dono e a ocupação intactos.
 */
export async function reshape(
  tx: TenantTx,
  rawRef: OccupancyRef,
  rawTarget: ReshapeTarget,
): Promise<void> {
  const ref = occupancyRef.parse(rawRef);
  const target = reshapeTarget.parse(rawTarget);
  const room = await tx.room.findFirst({
    where: { id: target.roomId, tenantId: ref.tenantId },
    select: { id: true },
  });
  if (!room) throw new NotFoundError();

  await guarded(tx, target, async () => {
    const where = { tenantId: ref.tenantId };
    const { count } =
      'stayId' in ref
        ? await tx.stay.updateMany({
            where: { ...where, id: ref.stayId },
            data: {
              roomId: target.roomId,
              checkIn: toDbDate(target.startDate),
              checkOut: toDbDate(target.endDate),
            },
          })
        : await tx.block.updateMany({
            where: { ...where, id: ref.blockId },
            data: {
              roomId: target.roomId,
              startDate: toDbDate(target.startDate),
              endDate: toDbDate(target.endDate),
            },
          });
    if (count === 0) throw new NotFoundError();
  });
}

/** Libera o quarto: a ocupação fica gravada, mas inativa (fora da EXCLUDE). */
export async function release(tx: TenantTx, rawRef: OccupancyRef): Promise<void> {
  const ref = occupancyRef.parse(rawRef);
  const owner = 'stayId' in ref ? { stayId: ref.stayId } : { blockId: ref.blockId };
  const { count } = await tx.roomOccupancy.updateMany({
    where: { tenantId: ref.tenantId, ...owner },
    data: { active: false },
  });
  if (count === 0) throw new NotFoundError();
}

/**
 * Quartos ativos sem ocupação ativa que se sobreponha a [startDate, endDate). Intervalos
 * meio-abertos: sair num dia e entrar no mesmo dia não conflita.
 */
export async function findAvailableRooms(
  tx: TenantTx,
  rawArgs: { tenantId: string; roomTypeId?: string; startDate: LocalDate; endDate: LocalDate },
): Promise<AvailableRoom[]> {
  const { tenantId, roomTypeId, startDate, endDate } = availabilityArgs.parse(rawArgs);
  const rooms = await tx.room.findMany({
    where: {
      tenantId,
      active: true,
      ...(roomTypeId ? { roomTypeId } : {}),
      occupancies: {
        none: {
          tenantId,
          active: true,
          startDate: { lt: toDbDate(endDate) },
          endDate: { gt: toDbDate(startDate) },
        },
      },
    },
    orderBy: [{ sortOrder: 'asc' }, { name: 'asc' }],
    select: { id: true, roomTypeId: true, name: true },
  });
  return rooms.map((r) => ({ roomId: r.id, roomTypeId: r.roomTypeId, name: r.name }));
}

/** Para a tela de nova reserva: exige `reservations.write`. */
export async function listAvailableRooms(
  headers: Headers,
  tenantSlug: string,
  args: { roomTypeId?: string; startDate: string; endDate: string },
): Promise<AvailableRoom[]> {
  const { tenantId } = await requireMembership(headers, tenantSlug, 'reservations.write');
  const { roomTypeId, startDate, endDate } = availabilityArgs.parse({ ...args, tenantId });
  return withTenant(tenantId, (tx) =>
    findAvailableRooms(tx, {
      tenantId,
      ...(roomTypeId ? { roomTypeId } : {}),
      startDate,
      endDate,
    }),
  );
}
