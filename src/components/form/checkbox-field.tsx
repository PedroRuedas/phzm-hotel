'use client';

import type { ComponentProps, ReactNode } from 'react';

/** Caixa de seleção com o rótulo inteiro clicável (alvo de 44px). */
export function CheckboxField({
  label,
  description,
  ...props
}: Omit<ComponentProps<'input'>, 'type'> & { label: string; description?: ReactNode }) {
  return (
    <label className="flex min-h-11 cursor-pointer items-start gap-3 rounded-lg py-2.5">
      <input
        type="checkbox"
        className="mt-0.5 size-5 shrink-0 cursor-pointer accent-primary"
        {...props}
      />
      <span className="flex flex-col gap-0.5">
        <span className="text-[0.9375rem] leading-snug font-medium">{label}</span>
        {description ? <span className="text-sm text-muted-foreground">{description}</span> : null}
      </span>
    </label>
  );
}
