# Phzm Hotel: design system

Hospitalidade brasileira, acolhedora, calma e elegante. É a recepção de uma pousada
bem cuidada, não um painel de SaaS genérico. Este documento é a fonte das regras; os
valores vivem em `src/app/globals.css` (tokens) e nos componentes em
`src/components/ui` (shadcn/ui, estilo `radix-nova`, já customizado).

## 1. Princípios

1. **Leve no celular.** A recepção e a governança usam o celular. Páginas curtas,
   alvos de toque de 44px no mínimo e a navegação principal na barra inferior, ao
   alcance do polegar.
2. **Uma cor de ação.** A terracota marca o que se clica e o que está ativo. Nada
   mais usa terracota.
3. **O status nunca depende só da cor.** Todo status leva texto e, quando couber,
   ícone (ex.: selo do teste: ampulheta + "30 dias de teste").
4. **Calma antes de densidade.** Muito espaço em branco, poucas bordas e só um nível
   de cartão (nunca cartão dentro de cartão).

## 2. Cores (OKLCH)

Os tokens seguem a convenção do shadcn (`--background`, `--primary`…) e somam os de
status (`--success`, `--warning`). O tema escuro (`.dark`, via `next-themes`, segue
o sistema) mantém o mesmo calor: verde-mata noturno, nunca preto puro.

| Token                  | Claro                   | Escuro                  | Papel                           |
| ---------------------- | ----------------------- | ----------------------- | ------------------------------- |
| `--background`         | `oklch(0.965 0.014 82)` | `oklch(0.2 0.022 160)`  | Linho / noite na mata           |
| `--foreground`         | `oklch(0.28 0.045 158)` | `oklch(0.93 0.02 85)`   | Verde-mata / linho              |
| `--card`               | `oklch(0.985 0.008 85)` | `oklch(0.235 0.024 160)`| Superfície elevada              |
| `--primary`            | `oklch(0.54 0.135 40)`  | `oklch(0.72 0.125 45)`  | Terracota: ação, ativo, foco    |
| `--primary-foreground` | `oklch(0.985 0.008 85)` | `oklch(0.2 0.022 160)`  | Texto sobre terracota           |
| `--secondary`          | `oklch(0.925 0.024 80)` | `oklch(0.29 0.025 158)` | Areia (selos, fundos de ícone)  |
| `--muted-foreground`   | `oklch(0.46 0.03 150)`  | `oklch(0.76 0.025 100)` | Texto de apoio                  |
| `--accent`             | `oklch(0.925 0.03 145)` | `oklch(0.3 0.035 150)`  | Sálvia clara (destaques calmos) |
| `--success`            | `oklch(0.47 0.075 150)` | `oklch(0.78 0.08 150)`  | Sálvia: ok, livre, limpo        |
| `--success-soft`       | `oklch(0.92 0.04 148)`  | `oklch(0.3 0.045 150)`  | Fundo de selo "ok"              |
| `--warning`            | `oklch(0.82 0.12 85)`   | `oklch(0.82 0.12 85)`   | Mostarda: atenção               |
| `--warning-soft`       | `oklch(0.94 0.05 90)`   | `oklch(0.32 0.05 85)`   | Fundo de selo "atenção"         |
| `--destructive`        | `oklch(0.5 0.17 27)`    | `oklch(0.7 0.16 27)`    | Erro, ação irreversível         |
| `--border`             | `oklch(0.87 0.02 80)`   | `oklch(0.33 0.022 158)` | Divisórias (decorativas)        |
| `--input`              | `oklch(0.62 0.025 120)` | `oklch(0.52 0.025 140)` | Borda de campo (3:1)            |
| `--ring`               | = `--primary`           | = `--primary`           | Anel de foco                    |
| `--sidebar`            | `oklch(0.28 0.045 158)` | `oklch(0.17 0.02 160)`  | Lateral do desktop (verde-mata) |
| `--radius`             | `0.75rem`               |                         | Base dos raios                  |

### Contraste conferido (WCAG 2.2)

Calculado a partir dos valores OKLCH convertidos para sRGB.

| Par                                 | Claro | Escuro | Mínimo        |
| ----------------------------------- | ----- | ------ | ------------- |
| foreground / background             | 12.95 | 14.65  | 4.5 (AAA 7)   |
| foreground / card                   | 13.73 | 13.46  | 4.5           |
| muted-foreground / background       | 6.34  | 8.41   | 4.5           |
| muted-foreground / muted            | 5.80  | 6.98   | 4.5           |
| primary-foreground / primary        | 5.14  | 6.95   | 4.5           |
| primary (texto/link) / background   | 4.85  | 6.95   | 4.5           |
| destructive / card                  | 6.27  | 5.77   | 4.5           |
| success / success-soft              | 5.27  | 6.91   | 4.5           |
| warning-foreground / warning        | 7.30  | 9.16   | 4.5           |
| input (borda) / background          | 3.27  | 3.30   | 3 (1.4.11)    |
| ring (foco) / background            | 4.85  | 6.95   | 3 (1.4.11)    |
| sidebar-foreground / sidebar        | 11.67 | 15.50  | 4.5           |
| sidebar-muted / sidebar             | 7.22  | 8.89   | 4.5           |

## 3. Tipografia

- **Títulos: Fraunces** (serifa humanista, variável, eixos `opsz` e `SOFT`), via
  `next/font` (`--font-fraunces`, utilitário `font-heading`). Todo `h1`–`h3` já usa
  Fraunces com `text-wrap: balance`. É a voz da casa.
- **Dados e interface: Inter** (`--font-inter`, `font-sans`).
- **Números tabulares** (`tabular-nums`) em dados: datas, diárias, valores, nº de
  quartos, contagens. `<time>` já vem tabular. **Não** aplicar no `body` inteiro: no
  Inter o `tnum` também alarga o hífen ("E-mail", slugs).

| Uso                       | Classe                                              |
| ------------------------- | --------------------------------------------------- |
| Título de página          | `text-4xl sm:text-5xl font-semibold tracking-tight` |
| Título de tela de entrada | `text-3xl sm:text-4xl font-semibold tracking-tight` |
| Título de seção           | `text-xl` a `text-2xl font-semibold tracking-tight` |
| Corpo                     | `text-base leading-relaxed` (inputs sempre 16px)    |
| Apoio / ajuda             | `text-sm text-muted-foreground`                     |
| Botão                     | `text-[0.9375rem] font-medium`                      |
| Mínimo absoluto           | `text-[0.6875rem]` (11px), só no "em breve" da barra |

## 4. Espaço, forma e camadas

- Escala do Tailwind (4px). Gutter lateral: `px-4` no celular, `sm:px-8`,
  `lg:px-12`. Conteúdo do app em `max-w-5xl`.
- Entre seções de página: `gap-10`. Dentro de formulário: `gap-5`/`gap-6`.
- **Raios (regra única):** controles interativos (botão, campo, item de menu)
  `rounded-lg` (12px); superfícies (cartões, blocos) `rounded-2xl`; selos e pílulas
  `rounded-full`.
- Sombras: nenhuma por padrão. A elevação vem do tom (`--card` sobre `--background`)
  e de bordas finas.
- Camadas (z-index): cabeçalho e barra inferior do celular `z-20`; folha (`Sheet`, ex.:
  "Mais" da barra inferior) e seu fundo `z-30`, assim como o diálogo central
  (`Dialog`, equivalente da folha no desktop); link "pular para o conteúdo" `z-50`.
  Dentro da grade do mapa (que é `isolate`, um contexto próprio), só a barra sendo
  arrastada sobe para `z-index: 1`. Nada além disso sem atualizar este documento.

## 5. Componentes e regras

- **Button** (`src/components/ui/button.tsx`): altura padrão 44px (`h-11`), `lg` 48px,
  `icon` 44×44. Clique com `scale-[0.98]`. Um primário (terracota) por tela/bloco; o
  resto `outline` ou `ghost`. Rótulo em uma linha.
- **Input**: 44px, texto 16px (o iOS não dá zoom), fundo `--card`, borda `--input`.
- **TextField** (`src/components/form/text-field.tsx`): rótulo acima, erro abaixo
  (ícone + texto, `role="alert"`), ajuda abaixo, tudo ligado por `aria-describedby`.
  Nunca usar placeholder como rótulo.
- **Field** do shadcn substitui o antigo `form` (no estilo `radix-nova`, `form` é um
  item vazio do registro). Validação no servidor (Zod) com mensagens em pt-BR
  devolvidas por `useActionState`; formulários com `noValidate` para as mensagens
  serem sempre as nossas.
- **Foco:** contorno terracota de 3px com folga de 2px em tudo (`:focus-visible`
  global); na lateral escura usa `--sidebar-ring`.
- **Toaster (sonner):** só para confirmações passageiras ("Convite enviado").
  Erros ficam no formulário, junto do campo.
- **Selos de status:** fundo `*-soft` + texto do status + ícone. Ex.: `TrialBadge`.
- **Shell do hotel:** lateral verde-mata no desktop (`lg+`), cabeçalho leve + barra
  inferior no celular (até 5 alvos, ordem do menu: só itens disponíveis; se não couberem
  todos, os 4 primeiros e um "Mais" que abre uma folha inferior com o resto). Itens de
  fases futuras aparecem desabilitados com "em breve" (na lateral e na folha "Mais", nunca
  na barra); itens são filtrados por papel com `can()`.
- **Estados vazios:** título acolhedor em Fraunces, uma frase do que vai aparecer e,
  se houver, a próxima ação (ex.: "Convidar a equipe"). Sem números inventados.
- **Ícones:** só `lucide-react` (o que o shadcn usa), traço 1.75 na navegação.

## 6. Movimento

Discreto (intensidade 3 de 10): transições de cor/escala de 200ms com
`cubic-bezier(0.16,1,0.3,1)` e entrada suave na landing. Tudo atrás de
`motion-safe:` / `motion-reduce:`; nada em loop.

## 7. Faça / não faça

**Faça**

- Escreva em pt-BR natural e direto ("Convidar alguém", "Entrar").
- Teste cada tela em 390px e 1280px, claro e escuro.
- Use `tabular-nums` em colunas de números.
- Ponha a ação principal no fim do formulário, largura total no celular.

**Não faça**

- Não use terracota em nada que não seja ação ou estado ativo.
- Não comunique status só com cor (bolinha verde/vermelha sem texto).
- Não use preto ou branco puros; não use roxo/azul de "SaaS".
- Não empilhe cartões dentro de cartões; não use sombras pesadas.
- Não use travessão longo (—) na interface; use vírgula, ponto ou dois-pontos.
- Não crie alvos de toque menores que 44px nas telas de recepção e governança.
