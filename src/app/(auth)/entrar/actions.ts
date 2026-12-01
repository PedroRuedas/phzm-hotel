'use server';

import { redirect } from 'next/navigation';

import { safeNextPath } from '@/server/auth/page-guard';
import { requireSession, listMyTenants } from '@/server/auth/session';
import {
  InvalidCredentialsError,
  signInFromAction,
  signOutFromAction,
} from '@/server/auth/sign-in';
import { RateLimitedError } from '@/server/security/rate-limit';

export interface SignInState {
  error?: string;
  email: string;
}

function text(formData: FormData, name: string): string {
  const value = formData.get(name);
  return typeof value === 'string' ? value : '';
}

export async function signInAction(_prev: SignInState, formData: FormData): Promise<SignInState> {
  const email = text(formData, 'email').trim().toLowerCase();
  const password = text(formData, 'password');
  if (!email || !password) {
    return { email, error: 'Informe e-mail e senha.' };
  }

  let sessionHeaders: Headers;
  try {
    sessionHeaders = await signInFromAction(email, password);
  } catch (error) {
    if (error instanceof InvalidCredentialsError) return { email, error: error.message };
    if (error instanceof RateLimitedError) return { email, error: error.message };
    console.error('signInAction: falha ao entrar', error);
    return { email, error: 'Não foi possível entrar agora. Tente de novo.' };
  }

  const next = safeNextPath(text(formData, 'next'));
  if (next) redirect(next);
  const { userId } = await requireSession(sessionHeaders);
  const [first] = await listMyTenants(userId);
  redirect(first ? `/${first.slug}` : '/');
}

export async function signOutAction(): Promise<void> {
  await signOutFromAction();
  redirect('/entrar');
}
