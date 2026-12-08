# Marca por hotel (white-label) — design curto

**Data:** 2026-12-04 · **Status:** aprovado por delegação (o usuário pediu para prosseguir sem perguntas, em 2026-12-02). As decisões marcadas com 🟡 são minhas; o usuário pode corrigir.

## Intenção

O Phzm Hotel continua sendo um SaaS para muitos hotéis. O primeiro piloto é o **Hotel Líder (Catanduva-SP)**, de um amigo do usuário, que quer ver o sistema com a própria logo e com a paleta **verde, vermelho e preto, com o vermelho em cerca de 20% da tela**.

O usuário pediu também uma **skill do Claude** que documente exatamente o que muda de um hotel para outro. Assim, para integrar o próximo hotel, basta trocar as mesmas peças.

## Objetivos

- Cada hotel (tenant) pode ter uma marca: logo, nome exibido e tokens de cor (claro e escuro).
- Sem marca, o hotel usa a marca padrão do Phzm, que é a de hoje.
- Trocar de hotel significa trocar **dados e uma pasta de marca**, sem mexer em componentes.
- Uma skill no repositório (`.claude/skills/hotel-branding/`) com o passo a passo, a lista do que muda e do que não muda, e os critérios de verificação.

## Não-objetivos

- Upload de logo e editor de cores pela tela, para o dono do hotel. 🟡 Fica para depois. Hoje a marca é revisada no código, como qualquer mudança.
- Domínio próprio por hotel. Fica para a Fase 6.
- Mudar fontes ou layout por hotel. Isso viraria um fork de UI.

## Anti-objetivos

- Fork de código por hotel ou `if (hotel === 'lider')` espalhado nos componentes.
- Uma marca que quebre o contraste (WCAG AA) ou confunda o vermelho da marca com o vermelho de erro ou ação destrutiva.

## Abordagens consideradas

1. **Registro de marcas no código + `tenant.brand_key` no banco** (escolhida 🟡). Cada marca é uma pasta em `src/brands/<chave>/`, com os tokens e o caminho da logo, e os assets ficam em `public/brands/<chave>/`. O tenant aponta para a marca por uma coluna. As marcas são versionadas, revisadas e testadas, e os hotéis são dados. Renomear o slug não quebra nada.
2. **Marca toda no banco**, com URL da logo e cores em colunas. É flexível, mas exige upload, armazenamento e validação de contraste em tempo de execução, o que é cedo demais para um piloto.
3. **Uma marca por deploy** (`BRAND=hotel-lider` no env). É simples, mas contradiz o multi-tenant: obrigaria um deploy por hotel.

## Design

- **`src/brands/types.ts`:**
  - `HotelBrand = { key; displayName; logo: { src; alt; width; height }; light: Partial<Record<ThemeToken, string>>; dark: Partial<…> }`.
  - `ThemeToken` é a lista fechada das variáveis de `globals.css`: background, foreground, card, primary, accent, sidebar-*, ring, chart-*, success, warning, destructive etc.
- **Registro.** `src/brands/registry.ts` com `BRANDS` e `getBrand(key | null) → HotelBrand | null`. A marca padrão é `null`, e o tema de `globals.css` fica intocado.
- **Banco.** `tenant.brand_key text NULL`. A aplicação valida a chave contra o registro; uma chave desconhecida cai no padrão e gera um log.
  - Atribuição por script: `pnpm brand:set <tenantSlug> <chave|padrao>`, usando a conexão owner e gravando audit `tenant.brand_changed`. 🟡 Sem tela por enquanto.
- **Aplicação.** O layout `/painel/[tenantSlug]` renderiza um `<style>` com `:root:not(.dark){…}` e `:root.dark{…}`, com especificidade maior que a de `globals.css`.
  - Aplica em `:root` (e não num `div`) para cobrir os portais: sheets, popovers e toasts.
  - Ao sair da área do hotel, o `<style>` desmonta e o tema volta ao padrão.
- **Logo.** A lateral do desktop mostra a logo do hotel e o nome. Abaixo, fica "por Phzm Hotel" em texto pequeno. O cabeçalho do celular mostra a logo pequena ao lado do nome.
  - O `BrandMark` do Phzm continua nas telas de entrada, cadastro e landing, que são do SaaS.
  - O `<title>` da área do hotel passa a usar `displayName`.
- **Paleta Hotel Líder** 🟡 (a logo não tem verde: o verde vem do pedido do usuário):
  - **Preto** é a base: lateral, cabeçalho e texto. O fundo do conteúdo fica num off-white neutro, sem o tom linho.
  - **Verde** é a cor de ação: `primary`, `ring` e os botões principais.
  - **Vermelho** é o acento, cerca de 20%:
    - item ativo da navegação;
    - faixa da marca na lateral;
    - destaque do "hoje" no mapa;
    - `chart-1`;
    - `accent`/badges;
    - foco na lateral.
  - **Erro e ação destrutiva** mudam para um carmim mais escuro, separado do vermelho da marca, e sempre vêm com texto ou ícone, como a regra que já existe.
  - **`success`** passa para um verde-azulado, para não se confundir com o verde de ação.
- **Logo.** Gerar `logo.png` de 512 px, otimizada, a partir de `public/brands/hotel-lider/logo-original.png` (1536 px, 2 MB). O original não vai para o bundle final; fica só como fonte. O fundo preto da logo combina com a lateral preta.
- **Guarda automática.** Um teste unitário percorre todas as marcas do registro e verifica:
  - contraste ≥ 4.5:1 entre texto e fundo nos pares foreground/background, card, primary/primary-foreground e sidebar;
  - contraste ≥ 3:1 para `ring` e `input`;
  - que o arquivo da logo existe.
  Isso vale para qualquer marca futura.
- **Demonstração local.** `pnpm brand:set pousada-demo hotel-lider` para ver a marca no hotel de demonstração.

## A skill (`.claude/skills/hotel-branding/SKILL.md`)

A skill é escrita para o Claude que vai integrar o próximo hotel:

- **Gatilho.** "nova marca, logo e cores de um hotel, white-label".
- **Checklist:**
  1. receber a logo e a paleta;
  2. criar `src/brands/<chave>/` e `public/brands/<chave>/`;
  3. mapear a paleta para os tokens, com a regra de proporção (base, ação e acento) e a separação entre erro e marca;
  4. registrar a marca;
  5. rodar o teste de contraste;
  6. atribuir a marca com `brand:set`;
  7. conferir visualmente lateral, mapa, ficha e celular.
- **O que nunca muda por hotel:** componentes, layout, fontes e `globals.css`.
- **Referência:** a marca `hotel-lider` como exemplo preenchido.

## Para o construtor decidir

Os valores OKLCH exatos dentro das regras acima, desde que passem no teste de contraste. Também o tamanho exato da logo na lateral e no celular.

## Adendo (2026-12-04): login com a marca do hotel

Pedido direto do usuário: ver o sistema "como se fosse o login do meu amigo". Isso substitui o 🟡 que mantinha a entrada só com a marca Phzm.

- Cada hotel com marca tem uma página de login própria, em `/entrar/<slug-do-hotel>`, com a logo, as cores e o nome do hotel. Embaixo fica "por Phzm Hotel".
- Um slug sem marca ou inexistente redireciona para `/entrar`, sem distinguir os dois casos.
- O cadastro e a landing continuam Phzm.
- O hotel piloto é criado por `pnpm db:seed:pilot`: Hotel Líder, slug `hotel-lider`, com dados de exemplo e a marca aplicada.
