'use client';

import { CircleAlert } from 'lucide-react';
import { useActionState, useEffect, useId, useState } from 'react';
import { toast } from 'sonner';

import { FormAlert } from '@/components/form/form-alert';
import { SubmitButton } from '@/components/form/submit-button';
import { TextField } from '@/components/form/text-field';
import { Field, FieldError, FieldLabel } from '@/components/ui/field';
import type { Role } from '@/server/auth/permissions';

import { type InviteState, inviteAction } from './actions';

export function InviteForm({
  tenantSlug,
  roles,
}: {
  tenantSlug: string;
  roles: Array<{ value: Role; label: string }>;
}) {
  const [state, formAction, pending] = useActionState(inviteAction.bind(null, tenantSlug), {
    fieldErrors: {},
  } as InviteState);
  const [email, setEmail] = useState('');
  const [role, setRole] = useState<Role | ''>('');
  const [handledAt, setHandledAt] = useState<number | undefined>(undefined);
  const roleId = useId();

  // Convite enviado: limpa os campos e avisa (uma vez por envio).
  if (state.sentAt && state.sentAt !== handledAt) {
    setHandledAt(state.sentAt);
    setEmail('');
    setRole('');
  }
  useEffect(() => {
    if (state.sentTo) toast.success(`Convite enviado para ${state.sentTo}.`);
  }, [state.sentAt, state.sentTo]);

  return (
    <form action={formAction} noValidate className="flex flex-col gap-5">
      {state.formError ? <FormAlert>{state.formError}</FormAlert> : null}
      <div className="grid gap-5 sm:grid-cols-[minmax(0,1fr)_14rem]">
        <TextField
          label="E-mail da pessoa"
          name="email"
          type="email"
          inputMode="email"
          autoComplete="off"
          required
          value={email}
          onChange={(e) => setEmail(e.target.value)}
          error={state.fieldErrors.email}
        />
        <Field data-invalid={state.fieldErrors.role ? true : undefined}>
          <FieldLabel htmlFor={roleId} className="text-foreground">
            Papel
          </FieldLabel>
          <select
            id={roleId}
            name="role"
            required
            value={role}
            onChange={(e) => setRole(e.target.value as Role)}
            aria-invalid={state.fieldErrors.role ? true : undefined}
            className="h-11 w-full rounded-lg border border-input bg-card px-3 text-base text-foreground aria-invalid:border-destructive"
          >
            <option value="" disabled>
              Escolha…
            </option>
            {roles.map((r) => (
              <option key={r.value} value={r.value}>
                {r.label}
              </option>
            ))}
          </select>
          {state.fieldErrors.role ? (
            <FieldError className="flex items-start gap-1.5">
              <CircleAlert aria-hidden="true" className="mt-0.5 size-4 shrink-0" />
              <span>{state.fieldErrors.role}</span>
            </FieldError>
          ) : null}
        </Field>
      </div>
      <SubmitButton pending={pending} pendingLabel="Enviando…" className="w-full sm:w-fit">
        Enviar convite
      </SubmitButton>
      <p role="status" className="sr-only">
        {state.sentTo ? `Convite enviado para ${state.sentTo}.` : ''}
      </p>
    </form>
  );
}
