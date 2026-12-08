'use client';

import Link from 'next/link';

import { Button } from '@/components/ui/button';

import './globals.css';

export default function GlobalError({ retry }: { retry: () => void }) {
  return (
    <html lang="pt-BR" className="font-[system-ui] antialiased">
      <body>
        <title>Erro ao carregar · Phzm Hotel</title>
        <main className="mx-auto flex min-h-dvh max-w-lg flex-col justify-center gap-5 px-4 py-8">
          <p className="text-sm font-medium text-muted-foreground">Erro 500</p>
          <h1 className="text-4xl font-semibold tracking-tight">
            Não foi possível carregar o Phzm Hotel
          </h1>
          <p className="text-muted-foreground">Tente novamente ou volte ao início.</p>
          <div className="flex flex-col gap-3 sm:flex-row">
            <Button type="button" onClick={retry}>
              Tentar novamente
            </Button>
            <Button asChild variant="outline">
              <Link href="/">Voltar ao início</Link>
            </Button>
          </div>
        </main>
      </body>
    </html>
  );
}
