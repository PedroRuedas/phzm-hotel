# Marca por hotel: plano de implementação

> **For agentic workers:** REQUIRED SUB-SKILL: Use superpowers:subagent-driven-development (recommended) or superpowers:executing-plans to implement this plan task-by-task. Steps use checkbox (`- [ ]`) syntax for tracking.

**Objetivo:** cada hotel (tenant) pode ter logo e cores próprias, vindas de um registro de marcas no código e de `tenant.brand_key`. O piloto é o Hotel Líder (verde, vermelho e preto, com o vermelho em cerca de 20%). Uma skill no repositório documenta como integrar o próximo hotel.

**Arquitetura:**
- As marcas são módulos TS em `src/brands/`, com os assets em `public/brands/<chave>/`.
- O tenant aponta para a marca por uma coluna, atribuída por um script com audit.
- O layout `/painel/[tenantSlug]` injeta um `<style>` que sobrescreve as variáveis CSS de `globals.css` em `:root`.

**Stack:** Next.js 16 App Router, Prisma 7 + Postgres 17, Tailwind 4 (variáveis OKLCH), Vitest, Playwright.

**Spec:** `docs/superpowers/specs/2026-12-04-marca-por-hotel-design.md`

## Restrições globais

- Tudo o que a regra anterior não pedir continua igual: `globals.css`, os componentes de `src/components/ui/`, as fontes e o layout. A marca só troca **variáveis CSS, logo e favicon**.
- Sem marca (`brand_key` nulo ou desconhecido), o hotel usa o tema atual do Phzm, sem mudança visual.
- Entrada, cadastro, landing e as páginas de status continuam com o `BrandMark` do Phzm.
- Cores em OKLCH, no mesmo formato de `globals.css`.
- Contraste mínimo, verificado por teste:
  - 4.5:1 para texto sobre fundo;
  - 3:1 para `ring` e `input` sobre `background`.
- O vermelho de erro/destrutivo precisa ficar visualmente distinto do vermelho da marca: diferença de luminosidade OKLCH ≥ 0.08 **ou** de matiz ≥ 15°.
- Nenhuma dependência nova.
- Textos para o usuário em pt-BR.
- Commits terminam com `Co-Authored-By: Claude Opus 5.5 <noreply@anthropic.com>`.

## Review Focus

1. **Portais fora do wrapper.** Sheet, popover, toast e diálogo renderizam no `body`. Eles também precisam sair com as cores da marca, por isso o estilo vai em `:root`, não num `div`. O teste e2e abre a folha "Mais" no celular e confere a cor.
2. **Modo escuro.** A regra da marca precisa vencer `.dark` de `globals.css` em especificidade, e a marca precisa ter os tokens escuros. Tanto a unidade quanto o e2e verificam a especificidade.
3. **`brand_key` com chave que não existe no registro** (por exemplo, uma marca removida ou um typo no banco). O hotel cai no padrão e não quebra; a falha vai para `console.warn`. Coberto por um teste unitário.
4. **Sair da área do hotel.** Ao sair (por logout ou indo para `/entrar`), o tema volta ao do Phzm. O `<style>` é renderizado sem `precedence`, para desmontar junto com o layout. Coberto por e2e.
5. **Caminho de escrita aberto.** Nenhuma action ou rota HTTP pode alterar `brand_key`; o único escritor é o script `brand:set`. Coberto por um teste que garante que nenhum `actions.ts` referencia `brandKey`.

---

### Task 1: Registro de marcas, marca Hotel Líder e guarda de contraste

**Arquivos:**
- Criar:
  - `src/brands/types.ts`
  - `src/brands/registry.ts`
  - `src/brands/contrast.ts`
  - `src/brands/hotel-lider/brand.ts`
  - `public/brands/hotel-lider/logo.png` (512×512)
  - `public/brands/hotel-lider/icon.png` (64×64)
- Testes: `tests/unit/brands.test.ts`

**Interfaces:**
- Produz:
  - `type ThemeToken`: união literal com **todas** as variáveis de `:root` em `src/app/globals.css`, sem o `--` (`'background' | 'foreground' | … | 'sidebar-ring'`), exceto `radius`.
  - `interface HotelBrand { key: string; displayName: string; logo: { src: string; alt: string; width: number; height: number }; icon: string; light: Partial<Record<ThemeToken, string>>; dark: Partial<Record<ThemeToken, string>> }`
  - `BRANDS: Readonly<Record<string, HotelBrand>>`
  - `getBrand(key: string | null | undefined): HotelBrand | null`: devolve `null` para nulo, e `null` com `console.warn` para chave desconhecida.
  - `brandStyleSheet(brand: HotelBrand): string`: gera `:root:not(.dark){--x:…;}` e `:root.dark{--x:…;}`. Omite um bloco quando o mapa correspondente está vazio.
  - `contrastRatio(a: string, b: string): number`: recebe duas cores `oklch(L C H)` e calcula o contraste WCAG via conversão OKLCH → sRGB linear → luminância relativa. Clampa os canais em [0,1].

- [ ] **Passo 1: Escrever os testes que falham** em `tests/unit/brands.test.ts`:
  - `contrastRatio('oklch(1 0 0)', 'oklch(0 0 0)')` ≈ 21 (±0.1); a cor contra ela mesma = 1.
  - `getBrand(null)` → `null`.
  - `getBrand('nao-existe')` → `null`, e `console.warn` chamado uma vez.
  - `getBrand('hotel-lider')?.displayName === 'Hotel Líder'`.
  - `brandStyleSheet` de uma marca com `light: { primary: 'oklch(0.5 0.1 150)' }` e `dark: {}` contém `:root:not(.dark){--primary:oklch(0.5 0.1 150);}` e não contém `:root.dark`.
  - **Para cada marca em `BRANDS`**, com os tokens efetivos = padrão de `globals.css` (ler e parsear `:root` e `.dark` do arquivo no teste) + os overrides da marca, nos dois modos:
    - contraste ≥ 4.5 nos pares `foreground/background`, `card-foreground/card`, `primary-foreground/primary`, `sidebar-foreground/sidebar`, `sidebar-primary-foreground/sidebar-primary`, `accent-foreground/accent`, `muted-foreground/background` e `warning-foreground/warning`;
    - contraste ≥ 3 nos pares `ring/background` e `input/background`;
    - `destructive` distinto de `sidebar-primary` e de `accent`, pela regra das Restrições globais;
    - `logo.src` e `icon` existem em `public/`.
- [ ] **Passo 2: Rodar** `pnpm vitest run tests/unit/brands.test.ts`. Resultado esperado: FAIL, porque os módulos ainda não existem.
- [ ] **Passo 3: Implementar** os quatro módulos e a marca `hotel-lider`.
  - **Logo:**
    - Gerar `logo.png` (512 px) e `icon.png` (64 px) uma única vez, a partir de `public/brands/hotel-lider/logo-original.png`, com qualquer ferramenta local, sem adicionar dependência. Por exemplo, o `sharp` que já vem com o Next, via `node -e` apontando para `node_modules/.pnpm`.
    - Depois, **remover `logo-original.png` do repositório**. Ele já está no histórico do commit do spec, se for preciso.
  - **Paleta do Hotel Líder**, fixada pelo spec:
    - **Preto como base.** `sidebar` ≈ L 0.16–0.20, croma baixo. `foreground` quase preto. O `background` do conteúdo é off-white neutro (croma ≤ 0.01).
    - **Verde como ação:** `primary` e `ring` em verde, matiz ≈ 145–155.
    - **Vermelho como acento, ≈ 20%:** `sidebar-primary` (item ativo e faixa), `accent`, `chart-1` e `sidebar-ring`, com matiz ≈ 25–30 e croma alto.
    - **`destructive`** em carmim mais escuro, separado do vermelho da marca.
    - **`success`** em verde-azulado (matiz ≈ 175–190).
    - Escrever os tokens escuros correspondentes.
- [ ] **Passo 4: Rodar** de novo. Resultado esperado: PASS. Rodar também `pnpm typecheck`, `pnpm lint` e `pnpm format:check`, todos com exit 0.
- [ ] **Passo 5: Commit** `feat(brands): registro de marcas por hotel, marca Hotel Líder e guarda de contraste`.

### Task 2: `tenant.brand_key`, contexto do tenant e script `brand:set`

**Arquivos:**
- Modificar:
  - `prisma/schema.prisma` (`Tenant.brandKey String? @map("brand_key")`)
  - `src/server/tenant-context.ts` (seleciona `brandKey` e expõe `brand: HotelBrand | null`)
  - `package.json` (script `"brand:set": "tsx scripts/brand-set.ts"`)
- Criar:
  - a migration `prisma/migrations/20261204090000_tenant_brand/migration.sql`
  - `src/modules/tenants/brand.ts`
  - `scripts/brand-set.ts`
- Testes:
  - `tests/integration/tenant-brand.test.ts`
  - `tests/integration/actions-auth.test.ts` (acrescentar a garantia do Review Focus 5)

**Interfaces:**
- Consome: `getBrand`, `BRANDS` e `HotelBrand` (Task 1).
- Produz:
  - `TenantContext.brand: HotelBrand | null`
  - `setTenantBrand(ownerDb, { tenantSlug: string; brandKey: string | null }): Promise<{ previous: string | null; current: string | null }>`, em `src/modules/tenants/brand.ts`. Recebe o client owner e:
    - recusa uma chave que não existe em `BRANDS` com `UnknownBrandError` ("Marca desconhecida: <chave>. Disponíveis: …");
    - recusa um slug inexistente com `TenantNotFoundError`;
    - grava o audit `tenant.brand_changed` com `{ previous, current }` em metadata, com ator nulo (sistema).
  - `pnpm brand:set <tenantSlug> <chave|padrao>`, em que `padrao` vira `null`. Imprime "Hotel <slug>: marca <anterior> → <nova>." e sai com 1 em erro, mostrando a mensagem.

- [ ] **Passo 1: Escrever os testes que falham:**
  - `setTenantBrand` grava a chave, e `getTenantContext` passa a devolver `brand.key === 'hotel-lider'`. Rodar `getTenantContext` com o helper de sessão dos testes de integração existentes.
  - `padrao`/`null` volta para `brand === null`.
  - Uma chave desconhecida lança `UnknownBrandError`, e nada muda no banco.
  - Um slug inexistente lança `TenantNotFoundError`.
  - Uma linha de audit `tenant.brand_changed` com `previous`/`current` corretos.
  - Uma `brand_key` gravada crua com um valor fora do registro faz `getTenantContext` devolver `brand: null`, sem lançar erro.
  - Em `actions-auth.test.ts`, nenhum arquivo `actions.ts` descoberto contém `brandKey` nem `brand_key`.
- [ ] **Passo 2: Rodar** `pnpm vitest run tests/integration/tenant-brand.test.ts`. Resultado esperado: FAIL.
- [ ] **Passo 3: Implementar.** A migration só adiciona a coluna nullable, sem CHECK, porque o registro vive no código. O RLS de `tenant` não muda. Rodar `pnpm db:migrate` contra o banco de dev.
- [ ] **Passo 4: Rodar** os testes. Resultado esperado: PASS. Rodar também `pnpm db:drift` (com `SHADOW_DATABASE_URL` do `.env.example` inline), que deve imprimir "No difference detected", e `pnpm typecheck`.
- [ ] **Passo 5: Commit** `feat(tenants): brand_key por hotel e script brand:set com auditoria`.

### Task 3: Aplicar a marca no shell, mais a skill e o README

**Arquivos:**
- Modificar: `src/app/(app)/painel/[tenantSlug]/layout.tsx`, `README.md`
- Criar:
  - `src/app/(app)/painel/[tenantSlug]/_shell/hotel-logo.tsx`
  - `.claude/skills/hotel-branding/SKILL.md`
- Testes: `tests/e2e/branding.spec.ts`

**Interfaces:**
- Consome: `TenantContext.brand` e `brandStyleSheet` (Tasks 1 e 2), além de `setTenantBrand` nos fixtures do e2e.
- Produz:
  - `HotelLogo({ brand, size: 'sidebar' | 'header' })`: `next/image` com `alt` da marca. Tamanho `sidebar` ≈ 112 px, `header` ≈ 36 px.
  - `generateMetadata` no layout, que devolve `icons: { icon: brand.icon }` quando há marca.

- [ ] **Passo 1: Escrever o e2e que falha**, `tests/e2e/branding.spec.ts`. O fixture cria um hotel pelo fluxo de cadastro existente e chama `setTenantBrand` pela conexão owner do e2e. Casos:
  - **Desktop:**
    - a lateral mostra `img[alt="<logo.alt>"]` e o texto "por Phzm Hotel";
    - `getComputedStyle(document.documentElement).getPropertyValue('--primary')` é igual ao `light.primary` da marca;
    - não aparece o monograma "P" do `BrandMark` na lateral.
  - **Celular:** o cabeçalho mostra a logo pequena. Ao abrir a folha "Mais", a cor de fundo de um botão primário (ou o `--primary` lido dentro do portal) bate com a marca.
  - **Modo escuro:** com `colorScheme: 'dark'` no contexto, ou pondo a classe `dark` no `html`, `--primary` é igual a `dark.primary`.
  - **Saída:** depois do logout, em `/entrar`, `--primary` volta ao valor do `:root` de `globals.css`.
  - **Sem marca:** um hotel sem marca mostra o `BrandMark` do Phzm, como antes.
- [ ] **Passo 2: Rodar o Playwright** numa config temporária na porta 3101 (a 3100 é do servidor de dev), apagando a config depois. Resultado esperado: FAIL.
- [ ] **Passo 3: Implementar o layout.**
  - Com `ctx.brand`, renderizar `<style>{brandStyleSheet(ctx.brand)}</style>` **sem** `precedence`/`href`, para que desmonte junto com o layout.
  - A lateral troca o `BrandMark` por `HotelLogo` + `displayName` + "por Phzm Hotel" em `text-xs text-sidebar-muted`.
  - O cabeçalho do celular põe `HotelLogo size="header"` antes do nome.
  - Sem marca, nada muda.
- [ ] **Passo 4: Escrever a skill** `.claude/skills/hotel-branding/SKILL.md`, com frontmatter `name: hotel-branding` e uma `description` que dispare em "logo/cores/paleta/marca de um hotel, white-label, novo hotel piloto". Corpo em pt-BR, enxuto:
  1. **O que muda por hotel:** só os itens desta lista.
     - `src/brands/<chave>/brand.ts`;
     - `public/brands/<chave>/{logo,icon}.png`;
     - uma entrada em `BRANDS`;
     - `pnpm brand:set <slug> <chave>`.
  2. **O que nunca muda:** `globals.css`, componentes, layout e fontes. Proibido `if (hotel === …)`.
  3. **Receita de paleta:** base, ação e acento, com a proporção pedida pelo cliente. Erro sempre separado do acento. `success` não colide com a cor de ação. Tokens escuros obrigatórios.
  4. **Logo:** 512 px e ícone de 64 px, gerados do original; o original não fica no repositório.
  5. **Verificação:**
     - `pnpm vitest run tests/unit/brands.test.ts` (contraste);
     - `pnpm test`;
     - o e2e `branding.spec.ts`;
     - conferência visual da lateral, do mapa, da ficha, da folha "Mais" no celular e do modo escuro.
  6. **Exemplo completo:** `src/brands/hotel-lider/brand.ts`, Hotel Líder em Catanduva-SP, com verde, vermelho (≈20%) e preto.
  7. **Remover uma marca:** primeiro `brand:set <slug> padrao` em todos os hotéis que a usam, depois apagar a pasta.
- [ ] **Passo 5: README.** Acrescentar uma seção curta, "Marca por hotel", com os comandos e um link para a skill. Incluir a demonstração local: `pnpm brand:set pousada-demo hotel-lider`.
- [ ] **Passo 6: Rodar** o e2e completo (porta temporária), `pnpm test`, `pnpm lint`, `pnpm typecheck`, `pnpm format:check` e `pnpm build`. Todos devem sair com exit 0.
- [ ] **Passo 7: Commit** `feat(ui): logo e cores do hotel no shell, skill hotel-branding`.

### Task 4: Login com a marca do hotel e o hotel piloto Hotel Líder

> Acrescentada em 2026-12-04 por pedido direto do usuário: "quero ver como se fosse o login do meu amigo". Isso substitui o 🟡 do spec que deixava a entrada só com a marca Phzm.

**Arquivos:**
- Criar:
  - `src/app/(hotel-auth)/entrar/[tenantSlug]/page.tsx` e o `layout.tsx` do grupo (ou outra estrutura equivalente que não colida com `/entrar`)
  - `src/modules/tenants/public-brand.ts`
  - `scripts/seed-pilot.ts`
- Modificar:
  - `src/modules/demo/seed-demo.ts` (aceitar `hotelName`)
  - `package.json` (`"db:seed:pilot": "tsx scripts/seed-pilot.ts"`)
  - `README.md`
  - `.claude/skills/hotel-branding/SKILL.md` (passo "login do hotel" e "hotel piloto")
- Testes: `tests/integration/public-brand.test.ts`, `tests/e2e/branding.spec.ts` (casos novos)

**Interfaces:**
- Consome: `getBrand` e `brandStyleSheet` (Task 1), `setTenantBrand` (Task 2), `HotelLogo` (Task 3).
- Produz:
  - `getPublicBrand(tenantSlug: string): Promise<{ tenantName: string; brand: HotelBrand } | null>`. Lê pela conexão owner só `name` e `brand_key`, sem sessão. Devolve `null` quando o slug não existe **ou** quando o hotel não tem marca, sem distinguir os dois casos.
  - Rota pública `/entrar/<tenantSlug>`:
    - com marca: a tela de login usa a logo grande, o `displayName` e o `<style>` da marca. O painel lateral do desktop fica preto, com a logo, e a frase passa a ser "Bem-vindo à recepção do <displayName>.". Embaixo, "por Phzm Hotel". Usa o mesmo `SignInForm`.
    - sem marca ou slug desconhecido: `redirect('/entrar')`.
    - depois de entrar, se o usuário é membro desse hotel, vai para `/<tenantSlug>`; se não, segue o destino normal do login.
  - `pnpm db:seed:pilot`: cria (idempotente) o hotel "Hotel Líder", com slug `hotel-lider`, dono `lider@phzm.local`, senha `SEED_PILOT_PASSWORD` (padrão `lider-phzm-2026` só fora de produção) e os mesmos quartos e reservas de exemplo. Atribui a marca `hotel-lider` e imprime a URL `/entrar/hotel-lider` e as credenciais.

- [ ] **Passo 1: Testes que falham:**
  - `getPublicBrand('hotel-lider')` com marca → `{ tenantName, brand.key === 'hotel-lider' }`.
  - Para um slug sem marca e para um slug inexistente, `getPublicBrand` devolve `null` nos dois casos, com o mesmo formato.
  - e2e em `/entrar/<slug-com-marca>`:
    - mostra `img[alt=<logo.alt>]`;
    - `--primary` é o da marca;
    - o login leva a `/painel/<slug>`, com a logo na lateral.
  - e2e: `/entrar/nao-existe` redireciona para `/entrar`.
- [ ] **Passo 2:** RED.
- [ ] **Passo 3:** Implementar. Rodar `pnpm db:seed:pilot` no banco de dev, que deve imprimir a URL e as credenciais.
- [ ] **Passo 4:** GREEN. Rodar `pnpm test`, o e2e completo (porta temporária), `lint`, `typecheck`, `format:check` e `build`.
- [ ] **Passo 5: Commit** `feat(brands): login com a marca do hotel e hotel piloto Hotel Líder`.
