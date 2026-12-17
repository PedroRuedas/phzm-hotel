'use client';

import { Printer } from 'lucide-react';

import { Button } from '@/components/ui/button';

/** Abre o "Imprimir" do navegador (onde dá para salvar como PDF). */
export function PrintButton() {
  return (
    <Button type="button" variant="outline" onClick={() => window.print()}>
      <Printer aria-hidden="true" />
      Imprimir ou salvar PDF
    </Button>
  );
}
