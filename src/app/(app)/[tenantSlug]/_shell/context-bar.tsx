import { ArrowUpRight, ShieldCheck } from 'lucide-react';

import { Button } from '@/components/ui/button';
import { ROLE_LABELS_PT } from '@/modules/invitations/invitation-email';
import type { Role } from '@/server/auth/permissions';

function ModeBadge() {
  return (
    <span className="inline-flex items-center gap-1.5 rounded-full bg-secondary px-3 py-1 text-xs font-semibold text-secondary-foreground">
      <ShieldCheck className="size-3.5" aria-hidden="true" />
      Painel de gestão
    </span>
  );
}

export function ContextBar({ slug, role }: { slug: string; role: Role }) {
  return (
    <header className="sticky top-0 z-20 hidden border-t-2 border-b border-border border-t-sidebar-primary bg-card/90 px-4 backdrop-blur-sm sm:px-8 lg:block lg:px-12">
      <div className="mx-auto flex min-h-14 w-full max-w-5xl items-center justify-between gap-3">
        <div className="flex items-center gap-3">
          <ModeBadge />
          <span className="hidden text-xs text-muted-foreground xl:inline">
            Área da equipe · {ROLE_LABELS_PT[role]}
          </span>
        </div>
        <Button asChild variant="outline" size="sm" className="h-11 gap-1.5">
          <a href={`/reservar/${slug}`} target="_blank" rel="noopener noreferrer">
            Ver vitrine pública
            <ArrowUpRight className="size-4" aria-hidden="true" />
          </a>
        </Button>
      </div>
    </header>
  );
}
