/**
 * Resultado das Server Actions de formulário. `null` é o estado inicial (nada enviado).
 * `at` muda a cada envio, para o formulário reagir uma vez por resposta.
 */
export type ActionResult =
  | { ok: true; at: number; message: string }
  | { ok: false; at: number; error: string; fieldErrors?: Record<string, string> };

export type ActionState = ActionResult | null;
