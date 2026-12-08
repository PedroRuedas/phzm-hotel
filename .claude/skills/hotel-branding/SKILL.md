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
- **`sidebar` é sempre escura** (L ≤ 0.35 nos dois modos; o teste cobra). A lateral do app e o
  painel do login mostram a logo com `mix-blend-lighten`, que só funciona sobre fundo escuro.
  Marca de cor clara? Leve-a para o acento e a ação, nunca para a lateral.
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

- Gere `logo.png` (512 px no lado maior; `width`/`height` reais em `brand.logo`) e `icon.png`
  (64×64) a partir do original do cliente, otimizados.
- O original não entra no repositório.
- A logo aparece em 208 px no login, 112 px na lateral (fundo `sidebar`) e 36 px no cabeçalho do
  celular (fundo claro). Se a logo tiver fundo próprio, aproxime `sidebar` desse fundo.
- **Regra da lateral escura:** sobre a lateral e o painel do login a logo usa
  `mix-blend-lighten`, por isso ela precisa ter **traço claro ou fundo escuro**. Logo de traço
  escuro sobre fundo transparente ou branco some (ou vira uma caixa): peça ao cliente a versão
  negativa/clara antes de cadastrar a marca.
- `alt` descritivo em pt-BR (ex.: "Brasão do Hotel Líder, Catanduva-SP").

## 5. Login do hotel

Todo hotel com marca ganha `/entrar/<slug>` sem código novo: logo grande na lateral preta,
"Bem-vindo à recepção do <displayName>.", "por Phzm Hotel" embaixo, as cores da marca e o
mesmo `SignInForm` (sem o convite ao teste grátis). Depois de entrar, membro do hotel vai para
`/<slug>`; os demais seguem o destino normal.

- A página lê a marca por `getPublicBrand` (`src/modules/tenants/public-brand.ts`), sem sessão.
  Ela devolve só `{ tenantName, brand }`. Slug fora do formato, inexistente, sem marca ou com
  chave desconhecida dão o mesmo `null`, e a página redireciona para `/entrar`. Não acrescente
  campos ao retorno: a rota é pública.
- O link a mandar para o hotel é `<APP_URL>/entrar/<slug>`. `/entrar`, cadastro e landing
  continuam Phzm.
- A página pública de reservas `/reservar/<slug>` (e `/reservar/<slug>/r/<token>`) também usa a
  marca, pelo mesmo `<style>` de `brandStyleSheet`, com "Reservas por Phzm Hotel" no rodapé.
  Hotel sem marca mostra o tema do Phzm.

## 6. Hotel piloto

`pnpm db:seed:pilot` cria, de forma idempotente, o "Hotel Líder" (`hotel-lider`, dono
`lider@phzm.local`, senha `SEED_PILOT_PASSWORD`, padrão `lider-phzm-2026` só com banco local),
com os quartos e reservas do demo e a marca aplicada por `setTenantBrand`. Imprime a URL e as
credenciais. Com `NODE_ENV=production`, recusa a menos que receba `--force` (e aí exige
`SEED_PILOT_PASSWORD`). Para outro piloto, siga o mesmo molde (`seedPilot` em
`src/modules/demo/seed-pilot.ts`) com nome, slug, e-mail e chave próprios.

**`db:seed:pilot` é só para demonstração e desenvolvimento, nunca para produção.** Hotel real
segue a seção abaixo.

## 7. Em produção (hotel real)

1. Faça merge da marca (`src/brands/<chave>/`, `public/brands/<chave>/`, entrada em `BRANDS`) na
   `main` e o deploy. A migration roda no pre-deploy, e o registro precisa estar no ar antes de
   qualquer `brand:set`, porque `setTenantBrand` valida a chave contra o registro local de quem
   roda o comando.
2. O hotel se cadastra normalmente em `/cadastro`, com o e-mail real do dono.
3. Rode `brand:set` com o `DATABASE_URL_OWNER` de produção, por exemplo
   `railway run pnpm brand:set <slug> <chave>`. Confira a saída (`padrão → <chave>`).
4. Mande ao dono o link `<APP_URL>/entrar/<slug>`.

## 8. Verificação

1. `pnpm vitest run tests/unit/brands.test.ts`: contraste, distinção do erro, lateral escura e
   arquivos da logo.
2. `pnpm test`.
3. O e2e `tests/e2e/branding.spec.ts`: logo na lateral, `--primary` da marca (também no portal
   da folha "Mais" e no modo escuro), só o favicon da marca, volta ao tema do Phzm ao sair,
   hotel sem marca intacto, `/entrar/<slug>` com a marca e o redirect de slug sem marca ou
   inexistente para `/entrar`.
4. Conferência visual com o hotel de demonstração (`pnpm brand:set pousada-demo <chave>`):
   `/entrar/pousada-demo` e a página pública `/reservar/pousada-demo` (busca e página da
   reserva, em aba anônima), no desktop e no celular, lateral, mapa, ficha da reserva, folha "Mais"
   no celular e modo escuro. Ao terminar, volte o demo ao tema do Phzm com
   `pnpm brand:set pousada-demo padrao`.

## 9. Exemplo completo

`src/brands/hotel-lider/brand.ts`: Hotel Líder, de Catanduva-SP. Pedido: verde, vermelho
(≈20%) e preto.

- Preto na base (lateral `oklch(0.13 0.004 60)`, texto). A lateral acompanha o fundo preto da
  logo, para não aparecer uma caixa em volta dela.
- Verde-esmeralda na ação (`primary` `oklch(0.45 0.105 158)`).
- Vermelho do brasão no acento (`sidebar-primary`, `chart-1`), com `accent` rosé suave.
- Carmim escuro no erro.
- `success` verde-azulado.
- Logo e ícone em `public/brands/hotel-lider/`.

## 10. Remover uma marca

1. `pnpm brand:set <slug> padrao` em todos os hotéis que a usam.
2. Depois, apague `src/brands/<chave>/`, `public/brands/<chave>/` e a entrada em `BRANDS`.

Se um banco ainda tiver a chave removida, o hotel cai no tema padrão com um `console.warn`, sem
quebrar. Mas não conte com isso: limpe antes.
