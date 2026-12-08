import type { Metadata } from 'next';
import { headers } from 'next/headers';
import { redirect } from 'next/navigation';

import { SignInForm } from '@/app/(auth)/entrar/sign-in-form';
import { brandStyleSheet } from '@/brands/registry';
import { BrandMark } from '@/components/brand/brand-mark';
import { getPublicHotelIdentity } from '@/modules/public-hotel/public-hotel';
import { HotelLogo } from '@/components/brand/hotel-logo';
import { BrandLoadingScreen } from '@/components/loading/brand-loading-screen';
import { currentHomePath } from '@/server/auth/home-path';
import { getPublicBrand } from '@/modules/tenants/public-brand';
import { listMyTenants, requireSession } from '@/server/auth/session';

export async function generateMetadata({
  params,
}: PageProps<'/entrar/[tenantSlug]'>): Promise<Metadata> {
  const { tenantSlug } = await params;
  const hotel = await getPublicBrand(tenantSlug);
  const name = hotel?.brand.displayName ?? (await getPublicHotelIdentity(tenantSlug))?.name;
  if (!name) return { title: 'Entrar', robots: { index: false, follow: false } };
  return {
    title: { absolute: `Entrar · ${name}` },
    description: `Recepção do ${name}.`,
    ...(hotel && { icons: { icon: hotel.brand.icon } }),
    // Página de um hotel específico: fora dos buscadores.
    robots: { index: false, follow: false },
  };
}

/** Já com sessão: membro deste hotel vai direto para ele; os demais, para a casa de sempre. */
async function signedInDestination(tenantSlug: string): Promise<string | null> {
  const requestHeaders = await headers();
  let userId: string;
  try {
    ({ userId } = await requireSession(requestHeaders));
  } catch {
    return null;
  }
  const hotels = await listMyTenants(userId);
  if (hotels.some((h) => h.slug === tenantSlug)) return `/${tenantSlug}`;
  return currentHomePath(requestHeaders);
}

/**
 * Login específico do hotel, com o tema padrão para hotéis sem marca.
 * Um slug desconhecido redireciona para o login geral.
 */
export default async function HotelSignInPage({ params }: PageProps<'/entrar/[tenantSlug]'>) {
  const { tenantSlug } = await params;
  const hotel = await getPublicBrand(tenantSlug);
  const name = hotel?.brand.displayName ?? (await getPublicHotelIdentity(tenantSlug))?.name;
  if (!name) redirect('/entrar');

  const destination = await signedInDestination(tenantSlug);
  if (destination) redirect(destination);

  if (!hotel) {
    return (
      <main className="mx-auto flex min-h-dvh w-full max-w-md flex-col justify-center gap-8 px-6 py-10">
        <BrandMark />
        <header className="grid gap-2">
          <h1 className="font-heading text-3xl font-semibold">Área do hotel</h1>
          <p className="text-muted-foreground">{name}</p>
        </header>
        <SignInForm tenant={tenantSlug} signUp={false} />
      </main>
    );
  }
  const { brand } = hotel;

  return (
    <div className="grid min-h-[100dvh] lg:grid-cols-[minmax(0,5fr)_minmax(0,7fr)]">
      {/* Sem `precedence`: desmonta com a página, e o /entrar do Phzm volta ao tema padrão. */}
      <style>{brandStyleSheet(brand)}</style>

      <aside className="relative hidden overflow-hidden bg-sidebar text-sidebar-foreground lg:flex lg:flex-col lg:justify-between lg:p-12">
        <div aria-hidden="true" />
        <div className="flex flex-col items-center gap-10 text-center">
          <div className="relative">
            {/* Halo discreto do acento da marca atrás da logo. */}
            <div
              aria-hidden="true"
              className="pointer-events-none absolute -inset-40 rounded-full bg-[radial-gradient(closest-side,var(--sidebar-primary),transparent)] opacity-[0.16]"
            />
            {/* `lighten`: o fundo escuro da logo some no painel (sem "caixa" em volta). */}
            <HotelLogo
              brand={brand}
              size="hero"
              className="relative rounded-none mix-blend-lighten"
            />
          </div>
          <div className="flex max-w-sm flex-col items-center gap-5">
            <span aria-hidden="true" className="h-px w-12 bg-sidebar-primary" />
            <p
              className="font-heading text-3xl leading-[1.2] tracking-tight text-balance xl:text-4xl"
              style={{ fontVariationSettings: '"SOFT" 50' }}
            >
              Bem-vindo à recepção do {brand.displayName}.
            </p>
          </div>
        </div>
        <p className="relative text-center text-sm text-sidebar-muted">por Phzm Hotel</p>
      </aside>

      <div className="flex flex-col">
        {/* Celular: faixa preta com a logo, para o brasão (fundo preto) não virar um quadrado. */}
        <header className="flex flex-col items-center gap-3 bg-sidebar px-4 pt-8 pb-6 text-sidebar-foreground lg:hidden">
          <HotelLogo brand={brand} size="compact" className="rounded-none mix-blend-lighten" />
          <span aria-hidden="true" className="h-px w-10 bg-sidebar-primary" />
        </header>

        <main className="flex flex-1 flex-col px-4 py-10 sm:px-8 lg:items-center lg:justify-center lg:py-16">
          <div className="mx-auto flex w-full max-w-md flex-col gap-8">
            <header className="flex flex-col gap-2">
              <p className="text-sm font-medium tracking-wide text-primary uppercase">
                {brand.displayName}
              </p>
              <h1 className="font-heading text-3xl font-semibold tracking-tight sm:text-4xl">
                Bem-vindo de volta
              </h1>
              <p className="text-base text-muted-foreground">Entre para abrir a recepção do dia.</p>
            </header>
            <SignInForm
              tenant={tenantSlug}
              signUp={false}
              pendingScreen={
                <BrandLoadingScreen brand={brand} overlay label="Abrindo a recepção…" />
              }
            />
            <p className="text-center text-sm text-muted-foreground lg:hidden">por Phzm Hotel</p>
          </div>
        </main>
      </div>
    </div>
  );
}
