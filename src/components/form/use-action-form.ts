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
export function useActionForm(
  action: FormAction,
  {
    resetOnSuccess = false,
    fields = [],
    onSuccess,
  }: {
    resetOnSuccess?: boolean;
    /** Campos que mostram o próprio erro. Erro em campo fora da lista sobe para o alerta. */
    fields?: readonly string[];
    /** Depois do aviso de sucesso (ex.: fechar a folha onde o formulário está). */
    onSuccess?: () => void;
  } = {},
) {
  const [state, dispatch, pending] = useActionState<ActionState, FormData>(action, null);
  const ref = useRef<HTMLFormElement>(null);
  const onSuccessRef = useRef(onSuccess);
  useEffect(() => {
    onSuccessRef.current = onSuccess;
  });

  useEffect(() => {
    if (!state?.ok) return;
    toast.success(state.message);
    if (resetOnSuccess) ref.current?.reset();
    onSuccessRef.current?.();
  }, [state, resetOnSuccess]);

  function onSubmit(event: FormEvent<HTMLFormElement>) {
    event.preventDefault();
    const form = new FormData(event.currentTarget);
    startTransition(() => dispatch(form));
  }

  const fieldErrors = state && !state.ok ? (state.fieldErrors ?? {}) : {};
  const formError = state && !state.ok ? state.error : undefined;
  // O alerta geral aparece sempre que nenhum erro de campo tem onde ser mostrado
  // (ex.: `roomTypeId`, que é oculto): a pessoa nunca fica sem saber o que falhou.
  const visible = Object.keys(fieldErrors).some((key) => fields.includes(key));
  const formAlert = visible ? undefined : formError;

  return {
    pending,
    fieldErrors,
    formAlert,
    formProps: { ref, onSubmit, noValidate: true } as const,
  };
}
