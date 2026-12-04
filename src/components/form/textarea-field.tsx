'use client';

import { type ComponentProps, type ReactNode, useId } from 'react';

import { Field, FieldDescription, FieldLabel } from '@/components/ui/field';

import { FieldErrorText } from './field-error-text';

interface TextareaFieldProps extends Omit<ComponentProps<'textarea'>, 'id'> {
  label: string;
  name: string;
  description?: ReactNode;
  error?: string;
}

export function TextareaField({ label, name, description, error, ...props }: TextareaFieldProps) {
  const id = useId();
  const errorId = error ? `${id}-error` : undefined;
  const descriptionId = description ? `${id}-description` : undefined;
  return (
    <Field data-invalid={error ? true : undefined}>
      <FieldLabel htmlFor={id} className="text-foreground">
        {label}
      </FieldLabel>
      <textarea
        id={id}
        name={name}
        rows={3}
        aria-invalid={error ? true : undefined}
        aria-describedby={[errorId, descriptionId].filter(Boolean).join(' ') || undefined}
        className="min-h-24 w-full min-w-0 rounded-lg border border-input bg-card px-3.5 py-2.5 text-base leading-relaxed focus-visible:border-ring aria-invalid:border-destructive dark:bg-input/30"
        {...props}
      />
      {error ? <FieldErrorText id={errorId}>{error}</FieldErrorText> : null}
      {description ? <FieldDescription id={descriptionId}>{description}</FieldDescription> : null}
    </Field>
  );
}
