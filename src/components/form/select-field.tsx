'use client';

import { type ComponentProps, type ReactNode, useId } from 'react';

import { Field, FieldDescription, FieldLabel } from '@/components/ui/field';
import { cn } from '@/lib/utils';

import { FieldErrorText } from './field-error-text';

interface SelectFieldProps extends Omit<ComponentProps<'select'>, 'id' | 'children'> {
  label: string;
  name: string;
  options: ReadonlyArray<{ value: string; label: string }>;
  description?: ReactNode;
  error?: string;
}

/** Seleção nativa (teclado e leitor de tela de graça), no mesmo molde do TextField. */
export function SelectField({
  label,
  name,
  options,
  description,
  error,
  className,
  ...props
}: SelectFieldProps) {
  const id = useId();
  const errorId = error ? `${id}-error` : undefined;
  const descriptionId = description ? `${id}-description` : undefined;
  return (
    <Field data-invalid={error ? true : undefined}>
      <FieldLabel htmlFor={id} className="text-foreground">
        {label}
      </FieldLabel>
      <select
        id={id}
        name={name}
        aria-invalid={error ? true : undefined}
        aria-describedby={[errorId, descriptionId].filter(Boolean).join(' ') || undefined}
        className={cn(
          'h-11 w-full min-w-0 rounded-lg border border-input bg-card px-3 text-base text-foreground focus-visible:border-ring aria-invalid:border-destructive dark:bg-input/30',
          className,
        )}
        {...props}
      >
        {options.map((o) => (
          <option key={o.value} value={o.value}>
            {o.label}
          </option>
        ))}
      </select>
      {error ? <FieldErrorText id={errorId}>{error}</FieldErrorText> : null}
      {description ? <FieldDescription id={descriptionId}>{description}</FieldDescription> : null}
    </Field>
  );
}
