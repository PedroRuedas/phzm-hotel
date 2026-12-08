import { CalendarCheck, MessageCircle, QrCode } from 'lucide-react';
import type { Metadata } from 'next';
import Link from 'next/link';

import { BrandMark } from '@/components/brand/brand-mark';
import { Button } from '@/components/ui/button';

export const metadata: Metadata = {
  title: { absolute: 'Phzm Hotel · Gestão para pousadas' },
};

const POINTS = [
  {
    icon: CalendarCheck,
    title: 'Um só calendário',
    body: 'Booking, Airbnb e reservas diretas no mesmo mapa. Quarto vendido some de todo lugar.',
  },
  {
    icon: QrCode,
    title: 'Pix na reserva direta',
    body: 'O hóspede reserva pela sua página e paga o sinal no Pix, sem comissão de canal.',
  },
  {
    icon: MessageCircle,
    title: 'WhatsApp automático',
    body: 'Confirmação, instruções de chegada e lembrete de check-out enviados na hora certa.',
  },
] as const;

/**
 * Landing provisória (a completa vem na Fase 6). Composição tipográfica com o motivo
 * da janela colonial em formas CSS; fotografia real da pousada entra na Fase 6.
 */
export default function LandingPage() {
  return (
    <div className="flex min-h-[100dvh] flex-col">
      <header className="mx-auto flex h-18 w-full max-w-6xl items-center px-4 sm:px-8">
        <Link href="/" className="rounded-lg" aria-label="Phzm Hotel, início">
          <BrandMark />
        </Link>
      </header>

      <main className="flex-1">
        <section className="mx-auto grid w-full max-w-6xl items-center gap-12 px-4 pt-10 pb-16 sm:px-8 md:grid-cols-[minmax(0,7fr)_minmax(0,5fr)] md:pt-16 md:pb-24">
          <div className="flex flex-col gap-7 motion-safe:animate-in motion-safe:fade-in motion-safe:slide-in-from-bottom-3 motion-safe:duration-700">
            <h1
              className="text-4xl leading-[1.08] font-semibold tracking-tight text-balance sm:text-5xl lg:text-6xl"
              style={{ fontVariationSettings: '"SOFT" 60' }}
            >
              Pousada cheia, recepção tranquila.
            </h1>
            <p className="max-w-[38ch] text-lg leading-relaxed text-muted-foreground sm:text-xl">
              Reservas organizadas, zero overbooking e mais reservas diretas sem comissão, com Pix e
              WhatsApp automáticos.
            </p>
            <div className="flex flex-col gap-3 sm:flex-row">
              <Button asChild size="lg">
                <Link href="/cadastro">Começar teste grátis de 30 dias</Link>
              </Button>
              <Button asChild size="lg" variant="outline">
                <Link href="/entrar">Entrar</Link>
              </Button>
            </div>
            <Link
              href="/reservar/hotel-lider"
              className="w-fit rounded-sm text-sm font-medium text-primary underline-offset-4 hover:underline"
            >
              Ver vitrine 3D (Hotel Líder)
            </Link>
          </div>

          {/* Janela colonial: arco verde-mata, folha sálvia, sol mostarda. Decorativo. */}
          <div
            aria-hidden="true"
            className="relative mx-auto hidden aspect-[4/5] w-full max-w-sm md:block"
          >
            <div className="absolute inset-x-6 top-0 bottom-0 rounded-t-full bg-sidebar motion-safe:animate-in motion-safe:fade-in motion-safe:duration-1000" />
            <div className="absolute inset-x-14 top-10 bottom-10 rounded-t-full border-[0.75rem] border-sidebar-accent bg-accent/90" />
            <div className="absolute top-1/2 left-1/2 h-[42%] w-1.5 -translate-x-1/2 bg-sidebar-accent" />
            <div className="absolute top-[18%] right-2 size-20 rounded-full bg-warning motion-safe:animate-in motion-safe:zoom-in-75 motion-safe:fade-in motion-safe:duration-1000" />
            <div className="absolute inset-x-0 bottom-0 h-6 rounded-md bg-primary" />
          </div>
        </section>

        <section aria-labelledby="como-titulo" className="border-t border-border bg-card/70">
          <div className="mx-auto flex w-full max-w-6xl flex-col gap-10 px-4 py-16 sm:px-8 md:py-20">
            <h2
              id="como-titulo"
              className="max-w-2xl text-3xl font-semibold tracking-tight sm:text-4xl"
            >
              Feito para quem recebe hóspede pelo nome
            </h2>
            <ul className="grid gap-x-10 gap-y-8 md:grid-cols-[minmax(0,1.25fr)_minmax(0,1fr)_minmax(0,1fr)]">
              {POINTS.map(({ icon: Icon, title, body }) => (
                <li key={title} className="flex flex-col gap-3">
                  <span className="grid size-11 place-items-center rounded-xl bg-secondary">
                    <Icon aria-hidden="true" className="size-5" strokeWidth={1.75} />
                  </span>
                  <h3 className="font-sans text-lg font-semibold">{title}</h3>
                  <p className="max-w-[40ch] text-base leading-relaxed text-muted-foreground">
                    {body}
                  </p>
                </li>
              ))}
            </ul>
          </div>
        </section>
      </main>

      <footer className="border-t border-border">
        <div className="mx-auto flex w-full max-w-6xl flex-col gap-2 px-4 py-8 text-sm text-muted-foreground sm:flex-row sm:justify-between sm:px-8">
          <p>Phzm Hotel, gestão para pousadas e pequenos hotéis.</p>
          <p>Feito no Brasil.</p>
        </div>
      </footer>
    </div>
  );
}
