'use server';

import { redirect } from 'next/navigation';

import {
  EmailTakenError,
  SlugTakenError,
  registerHotel,
  registerHotelSchema,
} from '@/modules/tenants/register-hotel';
import { slugify } from '@/modules/tenants/slug';
import { signInFromAction } from '@/server/auth/sign-in';

export type SignupField = 'ownerName' | 'email' | 'password' | 'hotelName' | 'slug';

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
    ({ slug } = await registerHotel(parsed.data));
  } catch (error) {
    if (error instanceof SlugTakenError) {
      return { fieldErrors: { slug: 'Este endereço não está disponível. Escolha outro.' } };
    }
    if (error instanceof EmailTakenError) {
      return { fieldErrors: { email: 'E-mail já cadastrado. Entre com ele ou use outro.' } };
    }
    console.error('signupAction: falha no cadastro', error);
    return { fieldErrors: {}, formError: 'Não foi possível criar a conta agora. Tente de novo.' };
  }

  // autoSignIn está desligado no Better Auth: entra aqui (o cookie vai via nextCookies).
  await signInFromAction(parsed.data.email, parsed.data.password);
  redirect(`/${slug}`);
}
