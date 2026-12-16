/**
 * Regras puras da governança: a ordem Sujo → Limpando → Limpo e o que Manutenção exige.
 * Sem banco, para testar e para a tela usar o mesmo "próximo passo" do servidor.
 */
import type { HousekeepingStatus } from '@/generated/prisma/enums';

export const MAINTENANCE_REASON_MIN = 3;
export const MAINTENANCE_REASON_MAX = 120;

/** Um status que o servidor recusa trocar (ex.: pular etapa), com a frase para a tela. */
export class InvalidRoomStatusChangeError extends Error {
  readonly code = 'INVALID_ROOM_STATUS_CHANGE' as const;
  constructor(message: string) {
    super(message);
    this.name = 'InvalidRoomStatusChangeError';
  }
}

/** Sujo → Limpando → Limpo. Fim da fila e Manutenção não têm próximo. */
export function nextStatus(status: HousekeepingStatus): HousekeepingStatus | null {
  if (status === 'DIRTY') return 'CLEANING';
  if (status === 'CLEANING') return 'CLEAN';
  return null;
}

/** O passo atrás (toque errado). Sujo e Manutenção não têm anterior. */
export function previousStatus(status: HousekeepingStatus): HousekeepingStatus | null {
  if (status === 'CLEAN') return 'CLEANING';
  if (status === 'CLEANING') return 'DIRTY';
  return null;
}

/**
 * Confere a troca `from` → `to` (diferentes). Permitidas: um passo para a frente ou para
 * trás; Manutenção a partir de qualquer status, com motivo de 3 a 120 caracteres; e de
 * Manutenção só para Sujo (o quarto precisa ser limpo de novo).
 */
export function checkRoomTransition(
  from: HousekeepingStatus,
  to: HousekeepingStatus,
  reason?: string,
): void {
  if (to === 'MAINTENANCE') {
    const length = reason?.trim().length ?? 0;
    if (length < MAINTENANCE_REASON_MIN || length > MAINTENANCE_REASON_MAX) {
      throw new InvalidRoomStatusChangeError(
        `Conte o motivo da manutenção, de ${MAINTENANCE_REASON_MIN} a ${MAINTENANCE_REASON_MAX} caracteres.`,
      );
    }
    return;
  }
  if (from === 'MAINTENANCE') {
    if (to === 'DIRTY') return;
    throw new InvalidRoomStatusChangeError(
      'Quarto em manutenção volta para Sujo, e só depois segue a limpeza.',
    );
  }
  if (nextStatus(from) === to || previousStatus(from) === to) return;
  throw new InvalidRoomStatusChangeError(
    'Esse quarto mudou de status. Atualize a tela e tente de novo.',
  );
}
