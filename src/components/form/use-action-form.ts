'use client';

import { type FormEvent, startTransition, useActionState, useEffect, useRef } from 'react';
import { toast } from 'sonner';

import type { ActionResult, ActionState } from '@/lib/action-result';

type FormAction = (prev: ActionState, form: FormData) => Promise<ActionResult>;

/**
 * Liga um formulário a uma Server Action com `useActionState`, sem o reset automático do
 * React 19 (que apagaria o que a pessoa digitou quando há erro). Em sucesso: aviso
 * passageiro e, se pedido, limpa os campos.
 */
export function useActionForm(action: FormAction, { resetOnSuccess = false } = {}) {
  const [state, dispatch, pending] = useActionState<ActionState, FormData>(action, null);
  const ref = useRef<HTMLFormElement>(null);

  useEffect(() => {
    if (!state?.ok) return;
    toast.success(state.message);
    if (resetOnSuccess) ref.current?.reset();
  }, [state, resetOnSuccess]);

  function onSubmit(event: FormEvent<HTMLFormElement>) {
    event.preventDefault();
    const form = new FormData(event.currentTarget);
    startTransition(() => dispatch(form));
  }

  const fieldErrors = state && !state.ok ? (state.fieldErrors ?? {}) : {};
  const formError = state && !state.ok ? state.error : undefined;

  return {
    pending,
    fieldErrors,
    formError,
    formProps: { ref, onSubmit, noValidate: true } as const,
  };
}
