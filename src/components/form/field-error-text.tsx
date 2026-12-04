import { CircleAlert } from 'lucide-react';

import { FieldError } from '@/components/ui/field';

/** Erro de campo: ícone + texto (nunca só a cor), ligado ao controle por `id`. */
export function FieldErrorText({ id, children }: { id?: string; children: string }) {
  return (
    <FieldError id={id} className="flex items-start gap-1.5">
      <CircleAlert aria-hidden="true" className="mt-0.5 size-4 shrink-0" />
      <span>{children}</span>
    </FieldError>
  );
}
