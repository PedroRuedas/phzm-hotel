---
name: hotel-branding
description: Use ao trocar logo, cores, paleta ou marca de um hotel no Phzm Hotel (white-label), ao integrar um novo hotel piloto com identidade própria, ou ao remover a marca de um hotel. Diz exatamente o que muda por hotel, o que nunca muda e como verificar.
---

# Marca por hotel (white-label)

Cada hotel (tenant) pode ter uma marca: logo, favicon, nome exibido e tokens de cor (claro e
escuro). Sem marca, vale o tema do Phzm (`globals.css`). A marca é código revisado; o hotel só
aponta para ela pela coluna `tenant.brand_key`.

## 1. O que muda por hotel (só isto)

- `src/brands/<chave>/brand.ts`: um `HotelBrand` (`src/brands/types.ts`) com `key`,
  `displayName`, `logo` (`src`, `alt`, `width`, `height`), `icon`, `light` e `dark`.
- `public/brands/<chave>/logo.png` (512 px) e `public/brands/<chave>/icon.png` (64 px).
- Uma entrada em `BRANDS` (`src/brands/registry.ts`).
- `pnpm brand:set <slugDoHotel> <chave>`: o único escritor de `brand_key` (conexão owner, grava
  audit `tenant.brand_changed`). Nenhuma action ou rota HTTP grava a marca.

## 2. O que nunca muda

`globals.css`, os componentes (`src/components/ui/` e o shell), o layout e as fontes. Nada de
`if (hotel === 'lider')` nem `if (brand.key === …)` em componente: tudo o que varia sai dos
tokens e de `brand.logo`. Precisa de algo que os tokens não cobrem? É mudança de produto para
todos os hotéis, não de marca.

## 3. Receita de paleta

Tokens em OKLCH, no formato de `globals.css`: `oklch(L C H)`. A lista fechada é `THEME_TOKENS`.

- **Base** (a cor que domina): lateral (`sidebar*`), texto (`foreground`), cabeçalhos. Fundo do
  conteúdo neutro e claro.
- **Ação**: `primary`, `ring`, `chart-2`. É a cor dos botões principais.
- **Acento**: na proporção pedida pelo cliente (ex.: "vermelho em ~20%"). Forte só em
  `sidebar-primary` (barra do item ativo), `sidebar-ring` e `chart-1`; `accent` é fundo suave do
  mesmo tom (L ≥ 0.9 no claro), porque pinta "hoje" no mapa e hovers.
- **Erro sempre separado do acento**: `destructive` com ΔL ≥ 0.08 **ou** Δmatiz ≥ 15° de
  `sidebar-primary`, `accent`, `sidebar-ring` e `chart-1`, nos dois modos.
- **`success` não colide com a ação**: se a ação for verde, `success` vai para verde-azulado.
- **Tokens escuros obrigatórios**: preencha `dark` com o mesmo cuidado; sem eles a marca some
  no modo escuro.
- Contraste mínimo (o teste cobra): 4.5:1 em texto sobre fundo; 3:1 em `ring`, `input`,
  `sidebar-muted`, `success` e `destructive` sobre o fundo.

## 4. Logo

- Gere `logo.png` (512×512) e `icon.png` (64×64) a partir do original do cliente, otimizados.
- O original não entra no repositório.
- A logo aparece em 112 px na lateral (fundo `sidebar`) e em 36 px no cabeçalho do celular
  (fundo claro). Se a logo tiver fundo próprio, aproxime `sidebar` desse fundo.
- `alt` descritivo em pt-BR (ex.: "Brasão do Hotel Líder, Catanduva-SP").

## 5. Verificação

1. `pnpm vitest run tests/unit/brands.test.ts`: contraste, distinção do erro e arquivos da logo.
2. `pnpm test`.
3. O e2e `tests/e2e/branding.spec.ts`: logo na lateral, `--primary` da marca (também no portal
   da folha "Mais" e no modo escuro), volta ao tema do Phzm ao sair, hotel sem marca intacto.
4. Conferência visual com o hotel de demonstração (`pnpm brand:set pousada-demo <chave>`):
   lateral, mapa, ficha da reserva, folha "Mais" no celular e modo escuro.

## 6. Exemplo completo

`src/brands/hotel-lider/brand.ts`: Hotel Líder, de Catanduva-SP. Pedido: verde, vermelho
(≈20%) e preto.

- Preto na base (lateral `oklch(0.18 0.005 60)`, texto).
- Verde-esmeralda na ação (`primary` `oklch(0.45 0.105 158)`).
- Vermelho do brasão no acento (`sidebar-primary`, `chart-1`), com `accent` rosé suave.
- Carmim escuro no erro.
- `success` verde-azulado.
- Logo e ícone em `public/brands/hotel-lider/`.

## 7. Remover uma marca

1. `pnpm brand:set <slug> padrao` em todos os hotéis que a usam.
2. Depois, apague `src/brands/<chave>/`, `public/brands/<chave>/` e a entrada em `BRANDS`.

Se um banco ainda tiver a chave removida, o hotel cai no tema padrão com um `console.warn`, sem
quebrar. Mas não conte com isso: limpe antes.
