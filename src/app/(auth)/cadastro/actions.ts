'use server';

import { redirect } from 'next/navigation';

import {
  EmailTakenError,
  SlugTakenError,
  registerHotel,
  registerHotelSchema,
} from '@/modules/tenants/register-hotel';
import { slugify } from '@/modules/tenants/slug';
import { enforceSignUpLimit } from '@/server/auth/attempt-limits';
import { signInFromAction } from '@/server/auth/sign-in';
import { RateLimitedError } from '@/server/security/rate-limit';

export type SignupField = 'ownerName' | 'email' | 'password' | 'hotelName' | 'slug' | 'acceptTerms';

export interface SignupState {
  fieldErrors: Partial<Record<SignupField, string>>;
  formError?: string;
}

const FIELD_MESSAGES: Record<SignupField, string> = {
  ownerName: 'Informe seu nome (de 2 a 80 letras).',
  email: 'Informe um e-mail válido.',
  password: 'A senha precisa ter de 10 a 128 caracteres.',
  hotelName: 'Informe o nome da pousada (de 2 a 80 letras).',
  slug: 'Use só letras, números e hífens (até 48 caracteres).',
  acceptTerms: 'Aceite os Termos de uso e a Política de privacidade para criar a conta.',
};

function text(formData: FormData, name: string): string {
  const value = formData.get(name);
  return typeof value === 'string' ? value : '';
}

export async function signupAction(_prev: SignupState, formData: FormData): Promise<SignupState> {
  const rawSlug = text(formData, 'slug').trim();
  const parsed = registerHotelSchema.safeParse({
    ownerName: text(formData, 'ownerName').trim(),
    email: text(formData, 'email').trim(),
    password: text(formData, 'password'),
    hotelName: text(formData, 'hotelName').trim(),
    // Campo opcional: vazio usa o nome da pousada; digitado, normaliza como a prévia.
    slug: rawSlug ? slugify(rawSlug) || rawSlug : undefined,
    acceptTerms: formData.get('acceptTerms') === 'on',
    // Versão anunciada que o formulário mostrou; registerHotel só grava se ainda for a anunciada.
    acceptedUpcomingTermsVersion: text(formData, 'upcomingTermsVersion').trim() || undefined,
  });

  if (!parsed.success) {
    const fieldErrors: SignupState['fieldErrors'] = {};
    for (const issue of parsed.error.issues) {
      const field = issue.path[0] as SignupField | undefined;
      if (field && field in FIELD_MESSAGES) fieldErrors[field] ??= FIELD_MESSAGES[field];
    }
    return { fieldErrors };
  }

  let slug: string;
  try {
    // Antes do Better Auth (registerHotel chama signUpEmail): 5 cadastros por IP/hora.
    await enforceSignUpLimit();
    ({ slug } = await registerHotel(parsed.data));
  } catch (error) {
    if (error instanceof SlugTakenError) {
      return { fieldErrors: { slug: 'Este endereço não está disponível. Escolha outro.' } };
    }
    if (error instanceof RateLimitedError) {
      return { fieldErrors: {}, formError: error.message };
    }
    if (error instanceof EmailTakenError) {
      return { fieldErrors: { email: 'E-mail já cadastrado. Entre com ele ou use outro.' } };
    }
    console.error('signupAction: falha no cadastro', error);
    return { fieldErrors: {}, formError: 'Não foi possível criar a conta agora. Tente de novo.' };
  }

  // autoSignIn está desligado no Better Auth: entra aqui (o cookie vai via nextCookies).
  let signedIn = true;
  try {
    await signInFromAction(parsed.data.email, parsed.data.password);
  } catch (error) {
    // A conta e o hotel já existem: em vez de erro 500, manda entrar com aviso.
    console.error('signupAction: conta criada, mas o login automático falhou', error);
    signedIn = false;
  }
  redirect(signedIn ? `/${slug}` : '/entrar?conta-criada=1');
}
