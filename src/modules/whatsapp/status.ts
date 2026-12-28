/**
 * Status de entrega da Meta aplicados ao `message_log` (spec 5B §5.5.6). Só andam para frente:
 * `SENT` < `DELIVERED` < `READ`; `FAILED` é final; um `failed` depois de entregue ou lida é
 * ignorado. A regra monotônica já torna o webhook idempotente (a Meta reenvia e manda fora de
 * ordem). Pura.
 */
import type { MessageStatus } from '@/generated/prisma/enums';

export type MetaStatusName = 'sent' | 'delivered' | 'read' | 'failed';

const TARGET: Record<MetaStatusName, MessageStatus> = {
  sent: 'SENT',
  delivered: 'DELIVERED',
  read: 'READ',
  failed: 'FAILED',
};

/** Ordem do caminho feliz; o que não está aqui (`FAILED`, `CANCELLED`) não anda mais. */
const RANK: Partial<Record<MessageStatus, number>> = {
  QUEUED: 0,
  SENDING: 0,
  SENT: 1,
  DELIVERED: 2,
  READ: 3,
};

/** O novo status da linha, ou `null` para ignorar o evento. */
export function advanceStatus(
  current: MessageStatus,
  incoming: MetaStatusName,
): MessageStatus | null {
  const currentRank = RANK[current];
  if (currentRank === undefined) return null;
  if (incoming === 'failed') return currentRank <= RANK.SENT! ? 'FAILED' : null;
  const target = TARGET[incoming];
  return RANK[target]! > currentRank ? target : null;
}
