'use client';

import { useRouter } from 'next/navigation';
import { useEffect, useRef } from 'react';
import { toast } from 'sonner';

import { syncCardSubscriptionAction } from './actions';

/**
 * Volta do checkout do Mercado Pago (`?cartao=retorno`): reconsulta o cartão uma vez, tira o
 * parâmetro da URL e atualiza a página. A página em si só lê; a gravação é desta action.
 */
export function CardReturnSync({ tenantSlug, active }: { tenantSlug: string; active: boolean }) {
  const router = useRouter();
  // Uma vez por montagem, mesmo com o efeito rodando duas vezes no modo estrito.
  const done = useRef(false);

  useEffect(() => {
    if (!active || done.current) return;
    done.current = true;
    // Sem cancelamento na limpeza: no modo estrito a 1ª execução é a única, e ela tem de terminar.
    void (async () => {
      try {
        const result = await syncCardSubscriptionAction(tenantSlug);
        if (result.ok && result.status === 'AUTHORIZED') {
          toast.success('Cobrança automática no cartão ativada.');
        }
      } catch {
        // Sem rede: o webhook e a varredura confirmam depois.
      }
      router.replace(`/${tenantSlug}/assinatura`, { scroll: false });
      router.refresh();
    })();
  }, [active, tenantSlug, router]);

  return null;
}
