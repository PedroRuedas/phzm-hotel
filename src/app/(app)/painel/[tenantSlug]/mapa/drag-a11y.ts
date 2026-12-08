import type { Announcements, ScreenReaderInstructions } from '@dnd-kit/core';

import { BLOCK } from './labels';
import type { DragData } from './map-bar';

/** O que está sendo arrastado, em palavras (nunca o id): hóspede ou tipo de bloqueio. */
function subject(data: unknown): string {
  const bar = (data as DragData | undefined)?.bar;
  if (!bar) return 'item';
  if (bar.reservation) return `reserva de ${bar.reservation.guestName}`;
  return BLOCK[bar.block?.kind ?? 'MAINTENANCE'].label.toLowerCase();
}

/**
 * Avisos do arrastar para leitor de tela. O padrão do dnd-kit é inglês e lê os ids
 * (UUIDs); aqui é pt-BR, com nome do hóspede e do quarto. O teclado não arrasta: a
 * instrução aponta para o caminho acessível (Enter abre os detalhes, "Mover").
 */
export function dragAccessibility(roomName: ReadonlyMap<string, string>): {
  announcements: Announcements;
  screenReaderInstructions: ScreenReaderInstructions;
} {
  const room = (over: { id: unknown } | null) => (over ? roomName.get(String(over.id)) : undefined);
  return {
    announcements: {
      onDragStart: ({ active }) => `Arrastando ${subject(active.data.current)}.`,
      onDragOver: ({ over }) => {
        const name = room(over);
        return name ? `Sobre o quarto ${name}.` : 'Fora dos quartos.';
      },
      onDragEnd: ({ over }) => {
        const name = room(over);
        return name
          ? `Soltou no quarto ${name}. Confirme no diálogo.`
          : 'Soltou fora dos quartos. Nada mudou.';
      },
      onDragCancel: () => 'Arrastar cancelado. Nada mudou.',
    },
    screenReaderInstructions: {
      draggable:
        'Para mudar datas ou quarto pelo teclado, pressione Enter para abrir os detalhes e escolha Mover.',
    },
  };
}
