'use client';

import type { ReactNode } from 'react';

import {
  Dialog,
  DialogContent,
  DialogDescription,
  DialogHeader,
  DialogTitle,
} from '@/components/ui/dialog';
import {
  Sheet,
  SheetContent,
  SheetDescription,
  SheetHeader,
  SheetTitle,
} from '@/components/ui/sheet';

/** Diálogo central no desktop (a partir da grade), folha inferior no celular (da lista). */
export type Surface = 'dialog' | 'sheet';

export function surfaceForViewport(): Surface {
  return window.matchMedia('(min-width: 1024px)').matches ? 'dialog' : 'sheet';
}

interface OverlayProps {
  surface: Surface;
  title: string;
  description?: ReactNode;
  onClose: () => void;
  /** Para onde o foco volta ao fechar (a barra ou o botão que abriu). */
  returnFocus?: () => void;
  children: ReactNode;
}

export function Overlay({
  surface,
  title,
  description,
  onClose,
  returnFocus,
  children,
}: OverlayProps) {
  const onOpenChange = (open: boolean) => {
    if (!open) onClose();
  };
  const onCloseAutoFocus = returnFocus
    ? (event: Event) => {
        event.preventDefault();
        returnFocus();
      }
    : undefined;

  if (surface === 'dialog') {
    return (
      <Dialog open onOpenChange={onOpenChange}>
        <DialogContent onCloseAutoFocus={onCloseAutoFocus}>
          <DialogHeader>
            <DialogTitle>{title}</DialogTitle>
            <DialogDescription className={description ? undefined : 'sr-only'}>
              {description ?? title}
            </DialogDescription>
          </DialogHeader>
          <div className="px-5">{children}</div>
        </DialogContent>
      </Dialog>
    );
  }
  return (
    <Sheet open onOpenChange={onOpenChange}>
      <SheetContent side="bottom" onCloseAutoFocus={onCloseAutoFocus}>
        <SheetHeader>
          <SheetTitle>{title}</SheetTitle>
          <SheetDescription className={description ? undefined : 'sr-only'}>
            {description ?? title}
          </SheetDescription>
        </SheetHeader>
        <div className="px-5">{children}</div>
      </SheetContent>
    </Sheet>
  );
}
