import type { Metadata, Viewport } from 'next';
import { Fraunces, Inter } from 'next/font/google';

import { ThemeProvider } from '@/components/theme-provider';
import { Toaster } from '@/components/ui/sonner';
import { APP_NAME } from '@/config/app';

import './globals.css';

// Serifa humanista para títulos (eixos de tamanho óptico e "suavidade").
const fraunces = Fraunces({
  variable: '--font-fraunces',
  subsets: ['latin'],
  axes: ['opsz', 'SOFT'],
  display: 'swap',
});

// Sans legível para dados, com números tabulares.
const inter = Inter({
  variable: '--font-inter',
  subsets: ['latin'],
  display: 'swap',
});

export const metadata: Metadata = {
  title: { default: APP_NAME, template: `%s · ${APP_NAME}` },
  description:
    'Sistema de gestão para pousadas e pequenos hotéis: reservas organizadas, zero overbooking e reservas diretas com Pix e WhatsApp.',
  applicationName: APP_NAME,
  // Declarado aqui (e não como src/app/favicon.ico, que o Next sempre injeta) para que a área
  // e o login de um hotel com marca troquem `icons` e fiquem só com o ícone da marca.
  icons: { icon: '/favicon.ico' },
};

export const viewport: Viewport = {
  themeColor: [
    { media: '(prefers-color-scheme: light)', color: '#f8f3e9' },
    { media: '(prefers-color-scheme: dark)', color: '#0d1913' },
  ],
};

export default function RootLayout({ children }: LayoutProps<'/'>) {
  return (
    <html
      lang="pt-BR"
      className={`${fraunces.variable} ${inter.variable} h-full antialiased`}
      suppressHydrationWarning
    >
      <body className="flex min-h-full flex-col">
        <ThemeProvider
          attribute="class"
          defaultTheme="system"
          enableSystem
          disableTransitionOnChange
        >
          {children}
          <Toaster position="top-center" />
        </ThemeProvider>
      </body>
    </html>
  );
}
