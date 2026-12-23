'use client';

import { Button } from '@/components/ui/button';

export default function WidgetError({ reset }: { reset: () => void }) {
  return (
    <main className="mx-auto flex w-full max-w-lg flex-col gap-4 p-4">
      <h1 className="font-heading text-xl font-semibold">Não foi possível carregar as reservas</h1>
      <Button type="button" onClick={reset}>
        Tentar novamente
      </Button>
    </main>
  );
}
