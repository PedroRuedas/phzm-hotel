import { TriangleAlert } from 'lucide-react';

/**
 * Aviso de conflito de calendário externo no quarto (D10): ícone + texto para leitor de tela,
 * nunca só a cor. Não aparece sem conflito.
 */
export function CalendarConflictBadge({ count }: { count: number }) {
  if (count <= 0) return null;
  const label = count === 1 ? '1 conflito de calendário' : `${count} conflitos de calendário`;
  return (
    <span className="inline-flex items-center text-destructive" title={label}>
      <TriangleAlert aria-hidden="true" className="size-4" strokeWidth={2} />
      <span className="sr-only">{label}</span>
    </span>
  );
}
