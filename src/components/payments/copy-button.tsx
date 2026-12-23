'use client';

import { Check, Copy } from 'lucide-react';
import { useEffect, useState } from 'react';

import { Button } from '@/components/ui/button';
import { cn } from '@/lib/utils';

/** Copia um texto (a chave Pix, o código) e confirma com ícone e texto, nunca só a cor. */
export function CopyButton({
  value,
  label,
  className,
}: {
  value: string;
  label: string;
  className?: string;
}) {
  const [copied, setCopied] = useState(false);
  useEffect(() => {
    if (!copied) return;
    const t = window.setTimeout(() => setCopied(false), 2500);
    return () => window.clearTimeout(t);
  }, [copied]);

  async function copy() {
    try {
      await navigator.clipboard.writeText(value);
      setCopied(true);
    } catch {
      // Sem permissão de área de transferência: seleciona o texto para copiar à mão.
      window.prompt('Copie a chave:', value);
    }
  }

  return (
    <Button
      type="button"
      size="lg"
      onClick={copy}
      aria-label={label}
      className={cn('w-full sm:w-auto', className)}
    >
      {copied ? <Check aria-hidden="true" /> : <Copy aria-hidden="true" />}
      <span aria-live="polite">{copied ? 'Copiada' : 'Copiar'}</span>
    </Button>
  );
}
