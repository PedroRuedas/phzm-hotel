'use client';

import { Button } from '@/components/ui/button';

export default function TenantError({ retry }: { retry: () => void }) {
  return (
    <section className="flex flex-col items-start gap-4 rounded-xl border bg-card p-6 text-card-foreground">
      <div className="flex flex-col gap-2">
        <h1 className="text-2xl font-semibold">Não foi possível carregar esta área do painel</h1>
        <p className="text-muted-foreground">Tente carregar o conteúdo novamente.</p>
      </div>
      <Button type="button" onClick={retry}>
        Tentar novamente
      </Button>
    </section>
  );
}
