'use client';

import { CircleAlert } from 'lucide-react';
import { type ComponentProps, type ReactNode, useId } from 'react';

import { Field, FieldDescription, FieldError, FieldLabel } from '@/components/ui/field';
import { Input } from '@/components/ui/input';
import { cn } from '@/lib/utils';

interface TextFieldProps extends Omit<ComponentProps<typeof Input>, 'id'> {
  label: string;
  name: string;
  description?: ReactNode;
  error?: string;
  /** Texto fixo antes do campo (ex.: `phzm.com.br/`). */
  prefix?: string;
}

/**
 * Rótulo acima, ajuda abaixo e erro abaixo do campo, ligados por aria-describedby.
 * O erro leva ícone e texto: nunca só a cor.
 */
export function TextField({
  label,
  name,
  description,
  error,
  prefix,
  className,
  ...inputProps
}: TextFieldProps) {
  const id = useId();
  const descriptionId = description ? `${id}-description` : undefined;
  const errorId = error ? `${id}-error` : undefined;
  const describedBy = [errorId, descriptionId].filter(Boolean).join(' ') || undefined;

  const input = (
    <Input
      id={id}
      name={name}
      aria-invalid={error ? true : undefined}
      aria-describedby={describedBy}
      className={cn(prefix && 'rounded-l-none border-l-0', className)}
      {...inputProps}
    />
  );

  return (
    <Field data-invalid={error ? true : undefined}>
      <FieldLabel htmlFor={id} className="text-foreground">
        {label}
      </FieldLabel>
      {prefix ? (
        <div className="flex">
          <span
            aria-hidden="true"
            className="inline-flex h-11 items-center rounded-l-lg border border-input bg-muted px-3 text-sm text-muted-foreground"
          >
            {prefix}
          </span>
          {input}
        </div>
      ) : (
        input
      )}
      {error ? (
        <FieldError id={errorId} className="flex items-start gap-1.5">
          <CircleAlert aria-hidden="true" className="mt-0.5 size-4 shrink-0" />
          <span>{error}</span>
        </FieldError>
      ) : null}
      {description ? <FieldDescription id={descriptionId}>{description}</FieldDescription> : null}
    </Field>
  );
}
