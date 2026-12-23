import { CalendarCheck, ClipboardCheck, QrCode } from 'lucide-react';
import type { Metadata } from 'next';
import Link from 'next/link';

import { BrandMark } from '@/components/brand/brand-mark';
import { Button } from '@/components/ui/button';

import { PLANS, ROOM_TOLERANCE } from '@/modules/billing/plans';

import { Pricing } from './_components/pricing';

export const metadata: Metadata = {
  title: { absolute: 'Phzm Hotel · Gestão para pousadas' },
};

const POINTS = [
  {
    icon: CalendarCheck,
    title: 'Um só calendário',
    body: 'Booking, Airbnb e reservas diretas no mesmo mapa. Os calendários são sincronizados a cada 15 minutos, com aviso de conflito.',
  },
  {
    icon: QrCode,
    title: 'Pix na reserva direta',
    body: 'O hóspede reserva pela sua página e paga o sinal no Pix, sem comissão de canal.',
  },
  {
    icon: ClipboardCheck,
    title: 'Pré-check-in por link',
    body: 'O hóspede preenche a ficha antes de chegar, e a recepção só confere. O WhatsApp oficial chega em breve.',
  },
] as const;

const PLAN_ROOMS = Object.values(PLANS)
  .map((p) => `${p.label} até ${p.rooms} quartos`)
  .join(', ');

const FAQ = [
  {
    q: 'Preciso de cartão para testar?',
    a: 'Não. O teste dura 30 dias, com tudo o que está disponível hoje, e você não informa cartão. Depois, a assinatura é paga por Pix.',
  },
  {
    q: 'Como recebo os Pix das reservas?',
    a: 'Direto na conta Mercado Pago do seu hotel, ou na sua chave Pix, se preferir conferir manualmente. O dinheiro não passa pela Phzm Hotel.',
  },
  {
    q: 'Funciona com Booking e Airbnb?',
    a: 'Sim, por calendário iCal. Importamos os calendários dos canais e exportamos o seu, e tudo é sincronizado a cada 15 minutos, com aviso se houver conflito de datas. Nas reservas feitas pela Phzm Hotel, o mesmo quarto não é vendido duas vezes.',
  },
  {
    q: 'Meus dados ficam seguros?',
    a: 'Cada hotel enxerga somente os seus próprios dados: reservas, hóspedes e pagamentos ficam isolados entre os hotéis. Você pode exportar ou anonimizar os dados de um hóspede.',
  },
  {
    q: 'Quantos quartos posso ter?',
    a: `Depende do plano: ${PLAN_ROOMS}. Cada plano permite mais ${ROOM_TOLERANCE} quartos ativos além do limite. Se você crescer, é só mudar de plano.`,
  },
  {
    q: 'E a ficha FNRH e o WhatsApp?',
    a: 'O sistema preenche a ficha do hóspede e oferece o pré-check-in por link. O envio automático da ficha ao governo e a integração oficial com o WhatsApp ainda não estão ativos.',
  },
  {
    q: 'Posso cancelar quando quiser?',
    a: 'Sim. Não há fidelidade: você cancela quando quiser, sem multa.',
  },
] as const;

/**
 * Landing: composição tipográfica com o motivo da janela colonial em formas CSS.
 */
export default function LandingPage() {
  return (
    <div className="flex min-h-[100dvh] flex-col">
      <a
        href="#conteudo"
        className="sr-only focus:not-sr-only focus:absolute focus:top-2 focus:left-2 focus:z-50 focus:rounded-lg focus:bg-background focus:p-3 focus:outline-3 focus:outline-ring"
      >
        Pular para o conteúdo
      </a>
      <header className="mx-auto flex w-full max-w-6xl flex-wrap items-center justify-between gap-2 px-4 py-3 sm:gap-4 sm:px-8">
        <Link href="/" className="rounded-lg" aria-label="Phzm Hotel, início">
          <BrandMark />
        </Link>
        <nav
          aria-label="Navegação principal"
          className="flex flex-wrap items-center gap-x-3 gap-y-1 sm:gap-x-5"
        >
          <Link
            href="#precos"
            className="inline-flex min-h-11 items-center rounded-sm text-sm font-medium hover:underline"
          >
            Preços
          </Link>
          <Link
            href="#duvidas"
            className="inline-flex min-h-11 items-center rounded-sm text-sm font-medium hover:underline"
          >
            Dúvidas
          </Link>
          <Link
            href="/entrar"
            className="inline-flex min-h-11 items-center rounded-sm text-sm font-medium hover:underline"
          >
            Entrar
          </Link>
          <Button asChild>
            <Link href="/cadastro">Começar teste</Link>
          </Button>
        </nav>
      </header>

      <main id="conteudo" tabIndex={-1} className="flex-1">
        <section className="mx-auto grid w-full max-w-6xl items-center gap-12 px-4 pt-10 pb-16 sm:px-8 md:grid-cols-[minmax(0,7fr)_minmax(0,5fr)] md:pt-16 md:pb-24">
          <div className="flex flex-col gap-7 motion-safe:animate-in motion-safe:fade-in motion-safe:slide-in-from-bottom-3 motion-safe:duration-700">
            <h1
              className="text-4xl leading-[1.08] font-semibold tracking-tight text-balance sm:text-5xl lg:text-6xl"
              style={{ fontVariationSettings: '"SOFT" 60' }}
            >
              Pousada cheia, recepção tranquila.
            </h1>
            <p className="max-w-[38ch] text-lg leading-relaxed text-muted-foreground sm:text-xl">
              Reservas organizadas, calendários sincronizados e mais reservas diretas sem comissão,
              com Pix direto na conta do seu hotel.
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

        <section
          aria-labelledby="precos-titulo"
          id="precos"
          className="border-t border-border [&_li]:min-w-0 [&_li_a]:h-auto [&_li_a]:min-h-11 [&_li_a]:py-2 [&_li_a]:text-center [&_li_a]:whitespace-normal"
        >
          <div className="mx-auto flex w-full max-w-6xl flex-col gap-8 px-4 py-16 sm:px-8 md:py-20">
            <h2
              id="precos-titulo"
              className="max-w-2xl text-3xl font-semibold tracking-tight sm:text-4xl"
            >
              Preços
            </h2>
            <Pricing />
          </div>
        </section>

        <section
          id="duvidas"
          aria-labelledby="faq-titulo"
          className="border-t border-border bg-card/70"
        >
          <div className="mx-auto flex w-full max-w-3xl flex-col gap-8 px-4 py-16 sm:px-8 md:py-20">
            <h2 id="faq-titulo" className="text-3xl font-semibold tracking-tight sm:text-4xl">
              Perguntas frequentes
            </h2>
            <div className="flex flex-col gap-3">
              {FAQ.map(({ q, a }) => (
                <details
                  key={q}
                  className="group rounded-xl border border-border bg-background px-4"
                >
                  <summary className="flex min-h-11 cursor-pointer items-center justify-between gap-3 py-3 text-base font-medium focus-visible:ring-2 focus-visible:ring-ring focus-visible:outline-none">
                    {q}
                    <span
                      aria-hidden="true"
                      className="text-xl text-muted-foreground transition-transform group-open:rotate-45"
                    >
                      +
                    </span>
                  </summary>
                  <p className="pb-4 text-base leading-relaxed text-muted-foreground">{a}</p>
                </details>
              ))}
            </div>
          </div>
        </section>
      </main>

      <footer className="border-t border-border">
        <div className="mx-auto flex w-full max-w-6xl flex-col gap-2 px-4 py-8 text-sm text-muted-foreground sm:flex-row sm:justify-between sm:px-8">
          <p>Phzm Hotel, gestão para pousadas e pequenos hotéis.</p>
          <nav aria-label="Informações legais" className="flex gap-2">
            <Link
              href="/termos"
              className="inline-flex min-h-11 items-center rounded-sm px-2 underline-offset-4 hover:underline"
            >
              Termos de uso
            </Link>
            <Link
              href="/privacidade"
              className="inline-flex min-h-11 items-center rounded-sm px-2 underline-offset-4 hover:underline"
            >
              Política de privacidade
            </Link>
          </nav>
        </div>
      </footer>
    </div>
  );
}
