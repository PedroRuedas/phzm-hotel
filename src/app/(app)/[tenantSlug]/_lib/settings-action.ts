/**
 * Moldura comum das actions de quartos e tarifas (fora do `actions.ts`, que só pode
 * exportar actions). Recusa antes de ler o formulário, chama o serviço (que autoriza de
 * novo e é a autoridade) e traduz cada erro conhecido para pt-BR, sem vazar erro cru.
 */
import { revalidatePath } from 'next/cache';
import { ZodError } from 'zod';

import type { ActionResult } from '@/lib/action-result';
import { InvalidMoneyError, parseBRL } from '@/lib/money';
import { RoomLimitError } from '@/modules/billing/gates';
import {
  DuplicateNameError,
  RoomHasFutureStaysError,
  type RoomHasFutureStaysReason,
  RoomTypeInUseError,
  type RoomTypeInUseReason,
} from '@/modules/inventory/inventory';
import { ForbiddenError, NotFoundError } from '@/server/auth/errors';

import { type ActionFailure, runMemberAction } from './member-action';

export const NO_PERMISSION = 'Você não tem permissão para mudar quartos e tarifas.';
const CHECK_FIELDS = 'Confira os campos destacados.';
const GENERIC = 'Não foi possível salvar agora. Atualize a página e tente de novo.';
const NOT_FOUND = 'Não encontramos esse item. Ele pode ter sido removido; atualize a página.';
const MONEY = 'Informe um valor em reais, como 250,00.';

const ROOM_TYPE_IN_USE: Record<RoomTypeInUseReason, string> = {
  ROOMS: 'Este tipo ainda tem quartos. Mova os quartos para outro tipo antes de excluir.',
  PRICING:
    'Este tipo tem regras de preço ou planos extras. Remova-os na tela de Tarifas antes de excluir.',
  REFERENCED: 'Este tipo já foi usado em reservas e não pode ser excluído.',
};
export const ROOM_HAS_FUTURE_STAYS: Record<RoomHasFutureStaysReason, string> = {
  DEACTIVATE: 'Este quarto tem reservas futuras. Mova ou cancele antes de desativar.',
  RETYPE: 'Este quarto tem reservas futuras. Mova ou cancele antes de mudar o tipo.',
};

/** Erro de leitura do formulário (antes do serviço): mensagens por campo. */
export class FormInputError extends Error {
  constructor(readonly fieldErrors: Record<string, string>) {
    super('Formulário inválido');
    this.name = 'FormInputError';
  }
}

const INTEGER = /^-?\d+$/;

/** Lê um FormData em tipos do domínio, acumulando erros por campo. */
export class FormReader {
  private readonly errors: Record<string, string> = {};
  constructor(private readonly form: FormData) {}

  text(name: string): string {
    const value = this.form.get(name);
    return typeof value === 'string' ? value.trim() : '';
  }

  /** Vazio vira null. */
  optionalText(name: string): string | null {
    return this.text(name) || null;
  }

  /** Inteiro obrigatório; vazio ou inválido registra `message`. */
  int(name: string, message: string): number {
    const value = this.optionalInt(name, message);
    if (value === null) {
      this.errors[name] ??= message;
      return Number.NaN;
    }
    return value;
  }

  optionalInt(name: string, message: string): number | null {
    const raw = this.text(name);
    if (!raw) return null;
    if (!INTEGER.test(raw)) {
      this.errors[name] ??= message;
      return null;
    }
    return Number(raw);
  }

  /** Reais digitados → centavos. Vazio: null (ou erro, se obrigatório). */
  money(name: string, { required }: { required: boolean }): number | null {
    const raw = this.text(name);
    if (!raw) {
      if (required) this.errors[name] ??= MONEY;
      return null;
    }
    try {
      return parseBRL(raw);
    } catch (error) {
      if (!(error instanceof InvalidMoneyError)) throw error;
      this.errors[name] ??= error.message === 'Valor alto demais.' ? error.message : MONEY;
      return null;
    }
  }

  /** Caixa de seleção: presente = true. */
  checked(name: string): boolean {
    return this.form.get(name) !== null;
  }

  ints(name: string): number[] {
    return this.form
      .getAll(name)
      .filter((v): v is string => typeof v === 'string' && INTEGER.test(v))
      .map(Number);
  }

  fail(name: string, message: string): void {
    this.errors[name] ??= message;
  }

  /** Lança se algum campo falhou; chame antes do serviço. */
  done(): void {
    if (Object.keys(this.errors).length > 0) throw new FormInputError({ ...this.errors });
  }
}

export interface SettingsActionOptions {
  /** Segmento da página da action (para voltar após o login), ex.: 'quartos'. */
  page: string;
  /** Segmentos a revalidar depois de gravar. */
  revalidate: string[];
  success: string;
  /** Mensagem por campo para falhas do Zod do serviço (as `custom` já vêm em pt-BR). */
  fieldMessages?: Record<string, string>;
  /** Campo que recebe o erro de nome/data duplicada. */
  duplicateField?: string;
  /** Erros do módulo que já trazem a mensagem final: devolva o texto, ou `null` para seguir. */
  knownError?: (error: unknown) => string | null;
}

function fromZod(error: ZodError, opts: SettingsActionOptions): Record<string, string> {
  const fieldErrors: Record<string, string> = {};
  for (const issue of error.issues) {
    const key = String(issue.path[0] ?? '');
    const known = opts.fieldMessages?.[key];
    if (!known && issue.code !== 'custom') continue;
    fieldErrors[key] ??= issue.code === 'custom' ? issue.message : known!;
  }
  return fieldErrors;
}

function translate(error: unknown, opts: SettingsActionOptions, at: number): ActionFailure {
  const known = opts.knownError?.(error);
  if (known) return { ok: false, at, error: known };
  if (error instanceof FormInputError) {
    return { ok: false, at, error: CHECK_FIELDS, fieldErrors: error.fieldErrors };
  }
  if (error instanceof ZodError) {
    const fieldErrors = fromZod(error, opts);
    return Object.keys(fieldErrors).length > 0
      ? { ok: false, at, error: CHECK_FIELDS, fieldErrors }
      : { ok: false, at, error: GENERIC };
  }
  if (error instanceof DuplicateNameError) {
    return {
      ok: false,
      at,
      error: CHECK_FIELDS,
      fieldErrors: { [opts.duplicateField ?? 'name']: error.message },
    };
  }
  if (error instanceof RoomTypeInUseError) {
    return { ok: false, at, error: ROOM_TYPE_IN_USE[error.reason] };
  }
  if (error instanceof RoomHasFutureStaysError) {
    return { ok: false, at, error: ROOM_HAS_FUTURE_STAYS[error.reason] };
  }
  if (error instanceof RoomLimitError) return { ok: false, at, error: error.message };
  if (error instanceof NotFoundError) return { ok: false, at, error: NOT_FOUND };
  if (error instanceof ForbiddenError) return { ok: false, at, error: NO_PERMISSION };
  console.error('settings action: falha inesperada', error);
  return { ok: false, at, error: GENERIC };
}

/**
 * Executa `work` com a sessão do request (`runMemberAction`). Sem sessão: redirect para
 * /entrar. Sem `settings.manage` (ou hotel inexistente): recusa antes de ler qualquer campo.
 */
export async function runSettingsAction(
  tenantSlug: string,
  opts: SettingsActionOptions,
  work: (requestHeaders: Headers) => Promise<void>,
): Promise<ActionResult> {
  const result = await runMemberAction(
    tenantSlug,
    { permission: 'settings.manage', denied: NO_PERMISSION, page: opts.page },
    work,
    (error, at) => translate(error, opts, at),
  );
  if (!result.ok) return result;
  for (const segment of opts.revalidate) revalidatePath(`/${tenantSlug}/${segment}`);
  return { ok: true, at: result.at, message: opts.success };
}
