<!-- BEGIN:nextjs-agent-rules -->

## This is NOT the Next.js you know

This version has breaking changes — APIs, conventions, and file structure may all differ from your training data. Read the relevant guide in `node_modules/next/dist/docs/` (resolved from this file's directory; in monorepos the `next` package may not be visible from the repo root) before writing any code. Heed deprecation notices.

This block is written and re-added by `next dev` — verify at `node_modules/next/dist/server/lib/generate-agent-files.js`. Removing it from a diff only re-creates the uncommitted change; committing it with your work keeps the tree clean.

<!-- END:nextjs-agent-rules -->

## Fluxo de trabalho: a `main` é a fonte da verdade

Este repositório tem duas pessoas (Pedro e Mantovani), cada uma com o seu agente (Claude Code, Codex).
A `main` no GitHub (`origin/main`) é a única versão oficial. Tudo o que está pronto entra nela, e
todo trabalho novo parte dela.

1. **Antes de começar qualquer tarefa:** `git fetch origin` e crie a branch a partir de
   `origin/main` atualizada (`git switch -c <tipo>/<assunto> origin/main`). Nunca parta de uma branch
   de fase antiga nem de uma cópia local desatualizada.
2. **Commit a cada alteração que funciona**, com mensagem em português no formato
   `tipo(escopo): descrição` (`feat`, `fix`, `docs`, `chore`, `refactor`, `test`). Nada de `.env`
   ou segredos no commit.
3. **Antes de levar para a `main`**, rode e deixe passar: `pnpm format:check`, `pnpm lint`,
   `pnpm typecheck`, `pnpm test`, `pnpm build` e `npx playwright test`. Se mudou o
   `prisma/schema.prisma`, crie a migração e rode `pnpm db:drift`.
4. **Integração:** abra um PR para a `main`, ou faça merge/push direto se a outra pessoa
   combinou. Antes, traga a `main` para a sua branch (`git merge origin/main`), resolva os conflitos
   e rode a verificação de novo.
5. **Depois do merge**, a próxima tarefa começa de novo no passo 1.

### Onde o projeto está (atualize ao fechar cada fase)

- Prontas na `main`: Fase 1 (fundação), Fase 2 (quartos, tarifas e mapa), marca por hotel,
  Fase 3A (reserva direta com Pix manual e telas de carregamento), o PR #1 (vitrine pública 3D,
  painel redesenhado e correções P0), o PR #2 (planta 2D no mapa e 3D na ficha) e a **Fase 3B
  (Mercado Pago)**, PR #3: OAuth, Pix automático, estornos pela API e link de pagamento do
  balcão. Spec e plano da 3B em `docs/superpowers/`. **Fase 4 (iCal e jobs)**: importação e
  exportação de calendários por quarto, job `ical.sync` a cada 15 minutos, conflitos só por aviso e
  alertas em "Hoje". Spec e plano em `docs/superpowers/` (2026-12-14). **Fase 5A (operação do
  hotel)**: conta da estadia com consumos, check-out com saldo zerado ou pendência do gerente,
  quarto sujo depois da saída, Governança no celular, Indicadores, ficha FNRH com pré-check-in por
  link e exportação e anonimização LGPD. Spec e plano em `docs/superpowers/` (2026-12-16).
  **Fase 6A (assinatura e onboarding)**: planos, assinatura por Pix da conta Mercado Pago da
  plataforma, estados de atraso, administração em `/admin`, "Primeiros passos", landing com
  preços e preparo do deploy no Railway. Spec e plano em `docs/superpowers/` (2026-12-18).
  **Fase 6B (cobrança no cartão, e-mails, operação e jurídico)**: backup cifrado no R2,
  heartbeats, Sentry com commit e runbook do piloto (`docs/operacao/runbook.md`); e-mails de
  cobrança pela outbox e fila `billing.notify`; esqueci minha senha; termos versionados com
  reaceite e pacote para o advogado (`docs/legal/`); cartão recorrente pelo `/preapproval` do MP da
  plataforma, com webhook, varredura `billing.card-sweep`, troca de plano e cancelamento. O cartão
  fica **desligado** (`MP_PLATFORM_CARD_ENABLED`) até a aplicação de produção do Mercado Pago e o
  roteiro do sandbox (runbook, "Ligar o cartão em produção"). Spec e plano em
  `docs/superpowers/` (2026-12-22).
- **Próxima: Fase 5B**, se ainda não entrou. Depende de contas externas: WhatsApp Cloud API
  (Meta), API da FNRH (gov.br com Cadastur) e um bucket R2 para templates e lembretes pelo
  WhatsApp, envio da ficha à FNRH por fila com os domínios da API, upload de documentos e os dados
  sensíveis (spec da 5A, §1). Pendências manuais da 6B, fora do código: a revisão do advogado, a
  aplicação de produção do MP com o roteiro do sandbox e as verificações de produção do runbook
  (§15).
- Depois: o que restar do roadmap (ver "Fases do roadmap" no `README.md` e a spec geral
  `docs/superpowers/specs/2026-12-01-phzm-hotel-design.md`). Cada fase nova ganha spec e plano em
  `docs/superpowers/` antes do código.
