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

import { isExclusionViolation, isForeignKeyViolation } from './pg-errors';
import { lockRooms } from './room-lock';

export { lockRooms } from './room-lock';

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

/** Quarto desativado não recebe ocupação nova (nem estadia movida para ele). */
export class RoomInactiveError extends Error {
  readonly code = 'ROOM_INACTIVE' as const;
  constructor(readonly roomId: string) {
    super('Este quarto está desativado e não pode receber reservas ou bloqueios.');
    this.name = 'RoomInactiveError';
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

export async function inSavepoint<T>(tx: TenantTx, fn: () => Promise<T>): Promise<T> {
  savepointSeq = (savepointSeq + 1) % Number.MAX_SAFE_INTEGER;
  const name = `occupancy_sp_${savepointSeq}`;
  await tx.$executeRawUnsafe(`SAVEPOINT ${name}`);
  let result: T;
  try {
    result = await fn();
  } catch (error) {
    try {
      await tx.$executeRawUnsafe(`ROLLBACK TO SAVEPOINT ${name}`);
      await tx.$executeRawUnsafe(`RELEASE SAVEPOINT ${name}`);
    } catch {
      // A falha do rollback (ex.: transação expirada) não pode esconder a causa original.
    }
    throw error;
  }
  await tx.$executeRawUnsafe(`RELEASE SAVEPOINT ${name}`);
  return result;
}

/**
 * Trava os quartos (ordenados), confere que o quarto de destino existe no hotel e está
 * ativo, roda `fn` num savepoint e traduz 23P01 em RoomUnavailableError. A leitura de
 * `room.active` vem DEPOIS do lock: com `updateRoom({active:false})` pegando o mesmo lock,
 * quem chega depois de uma desativação já a enxerga.
 */
async function guarded(
  tx: TenantTx,
  tenantId: string,
  lockIds: readonly string[],
  target: ReshapeTarget,
  fn: () => Promise<void>,
) {
  await lockRooms(tx, lockIds);
  const room = await tx.room.findFirst({
    where: { id: target.roomId, tenantId },
    select: { active: true },
  });
  if (!room) throw new NotFoundError();
  if (!room.active) throw new RoomInactiveError(target.roomId);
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
 * Cria (ou reativa, se foi liberada) a ocupação ativa da estadia ou do bloqueio. Quarto e
 * datas informados precisam ser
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
  await guarded(tx, input.tenantId, [input.roomId], input, async () => {
    // Dono com ocupação liberada (ex.: reserva expirada cujo sinal chegou depois): a linha
    // é única por dono, então volta a ficar ativa em vez de nascer outra. Quarto e datas já
    // são os do dono (cascade), e a EXCLUDE reavalia a linha ao reativar.
    const byOwner = input.kind === 'STAY' ? { stayId: input.stayId } : { blockId: input.blockId };
    const { count } = await tx.roomOccupancy.updateMany({
      where: { tenantId: input.tenantId, ...byOwner, active: false },
      data: { active: true },
    });
    if (count > 0) return;
    try {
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
    } catch (error) {
      // A FK de 5 colunas recusou: um reshape do dono foi confirmado entre a conferência
      // acima e este insert. Mesmo significado da conferência, mesmo erro.
      if (isForeignKeyViolation(error)) throw new OccupancyOwnerMismatchError();
      throw error;
    }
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
  // Trava a ORIGEM e o destino: numa troca cruzada concorrente (A: R1→R2, B: R2→R1),
  // travar só o destino deixa cada tupla nova esperando a antiga da outra → 40P01.
  const current = await loadOwner(tx, ref);

  await guarded(tx, ref.tenantId, [current.roomId, target.roomId], target, async () => {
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
  // Leitura: o painel suspenso fica só para consulta (D4).
  const { tenantId } = await requireMembership(headers, tenantSlug, 'reservations.write', {
    allowWhenSuspended: true,
  });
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
