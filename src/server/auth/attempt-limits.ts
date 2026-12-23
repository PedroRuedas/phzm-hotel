import { headers } from 'next/headers';

import { getEnv } from '@/env';
import { RateLimitedError, consumeRateLimit } from '@/server/security/rate-limit';

const SIGN_IN_WINDOW = 15 * 60;
const SIGN_UP_WINDOW = 60 * 60;

/** IP do cliente: primeiro item do x-forwarded-for (proxy da plataforma), senão 'unknown'. */
export async function clientIp(): Promise<string> {
  const forwarded = (await headers()).get('x-forwarded-for');
  const first = forwarded?.split(',')[0]?.trim();
  return first || 'unknown';
}

async function consumeOrThrow(key: string, limit: number, windowSeconds: number): Promise<void> {
  const { allowed, retryAfterSeconds } = await consumeRateLimit(key, limit, windowSeconds);
  if (!allowed) throw new RateLimitedError(retryAfterSeconds);
}

/**
 * Antes de qualquer login com senha (o auth.api do servidor não passa pelo rate
 * limiter HTTP do Better Auth): 5 por e-mail e 20 por IP a cada 15 min.
 */
export async function enforceSignInLimit(email: string): Promise<void> {
  await consumeOrThrow(`signin:email:${email.trim().toLowerCase()}`, 5, SIGN_IN_WINDOW);
  await consumeOrThrow(`signin:ip:${await clientIp()}`, 20, SIGN_IN_WINDOW);
}

/** Antes de criar conta: `SIGNUP_LIMIT_PER_HOUR` cadastros por IP por hora (padrão 5). */
export async function enforceSignUpLimit(): Promise<void> {
  const limit = getEnv().SIGNUP_LIMIT_PER_HOUR;
  await consumeOrThrow(`signup:ip:${await clientIp()}`, limit, SIGN_UP_WINDOW);
}

const PASSWORD_RESET_WINDOW = 60 * 60;

/**
 * Antes de pedir o link de redefinição: 3 por e-mail e 10 por IP por hora. Conta também para
 * e-mail sem conta, então a resposta do limite não revela se a conta existe.
 */
export async function enforcePasswordResetLimit(email: string): Promise<void> {
  await consumeOrThrow(`reset:email:${email.trim().toLowerCase()}`, 3, PASSWORD_RESET_WINDOW);
  await consumeOrThrow(`reset:ip:${await clientIp()}`, 10, PASSWORD_RESET_WINDOW);
}

/** Antes de gravar a senha nova pelo link: 20 envios por IP por hora. */
export async function enforcePasswordResetSubmitLimit(): Promise<void> {
  await consumeOrThrow(`reset:submit:ip:${await clientIp()}`, 20, PASSWORD_RESET_WINDOW);
}
