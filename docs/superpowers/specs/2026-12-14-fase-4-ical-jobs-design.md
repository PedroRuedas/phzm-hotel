# Fase 4 — iCal e jobs (design)

**Data:** 2026-12-14 · **Status:** aprovado por delegação. O usuário pediu "pode seguir com a fase 4" e, desde 2026-12-02, que eu prossiga sem perguntar. As decisões marcadas 🟡 são minhas, e o usuário pode corrigi-las.

**Base:**
- o spec principal `2026-12-01-phzm-hotel-design.md`: D10 (iCal por quarto físico, conflito só alerta), D18 (WhatsApp saiu da Fase 4), §9.5 (importação e exportação), §12 (segurança e rate limit) e o roadmap da Fase 4;
- o que já existe: `Block` com `kind = EXTERNAL` e `externalUid`, a ocupação única com exclusão (`room_occupancy`), `removeBlock` que já recusa apagar um `EXTERNAL` ("é removido pelo sync do iCal"), o worker com pg-boss e o `sealSecret`/`openSecret` da 3B.

## Por quê

A maioria das pousadas vende também no Booking e no Airbnb. Hoje, uma reserva que chega por lá não aparece no mapa, e a recepção precisa bloquear o quarto na mão. É assim que acontece o overbooking entre canais, a dor nº 1 da spec geral.

Com a Fase 4:
- cada quarto **puxa o calendário** do Booking/Airbnb a cada 15 min, e as noites vendidas lá viram bloqueios no mapa;
- cada quarto **publica o próprio calendário** (`.ics`), que o hotel cola no Booking/Airbnb, para eles fecharem as noites vendidas aqui;
- quando os dois lados venderam a mesma noite, o sistema **alerta** e nunca apaga nem move nada (D10);
- um calendário que parou de sincronizar há mais de 2 h **alerta** também.

O material de venda diz exatamente isto: dentro do Phzm, o overbooking é impossível; entre canais, o atraso das OTAs existe e é minimizado e alertado.

## Objetivos

1. **Calendários do quarto** (tela do quarto, em Quartos). Quem tem `reservations.write` vê; quem tem `settings.manage` (Dono e Gerente, a mesma permissão que já edita quartos) 🟡 cadastra, edita e remove. Para cada quarto físico:
   - **Importar:** lista de calendários externos, cada um com o canal (`BOOKING`, `AIRBNB`, `OTHER`), a URL (mostrada mascarada: só o domínio), o último sucesso, o último erro em pt-BR e os botões "Sincronizar agora" e "Remover".
   - **Exportar:** o link `https://<APP_URL>/ical/<token>.ics` com "Copiar" e "Gerar novo link" (rotação: o link antigo para de funcionar na hora).
2. **Importação** (`syncIcalFeed`), chamada pelo job e pelo botão:
   - baixa a URL **fora de transação**, com proteção contra SSRF (abaixo);
   - interpreta os `VEVENT` com `DTSTART` e `DTEND` (parse tolerante, ver "Datas");
   - faz o diff pelo `UID` contra os bloqueios `EXTERNAL` daquele calendário:
     - **novo:** cria o `Block EXTERNAL` e a ocupação, num savepoint. Se o banco recusar (`23P01`, noite já ocupada), grava um `SyncConflict` aberto e um audit de alerta.
     - **alterado** (datas mudaram): move o bloco e a ocupação no savepoint. Se houver conflito, o bloco antigo continua e fica um `SyncConflict`.
     - **sumiu** do feed (ou `STATUS:CANCELLED`): remove o bloco e desativa a ocupação.
   - grava `lastSyncAt`, e `lastSuccessAt` só quando o download e o parse deram certo. Uma falha (rede, HTTP, formato) grava `lastError` e **não mexe em bloco nenhum** 🟡: um feed vazio por erro do provedor não pode liberar noites.
   - **Feed que volta vazio** sem erro: só remove os blocos se a resposta for um `VCALENDAR` válido 🟡 (um HTML de erro com 200 não conta).
3. **Conflitos** (`SyncConflict`). Um conflito aberto aparece:
   - em "Hoje", num cartão "Conflitos de calendário (N)" com o quarto, as noites, o canal e a reserva local em choque;
   - no mapa, como aviso na linha do quarto 🟡.
   A equipe resolve fora do sistema (cancela lá ou realoca aqui). A **próxima sincronização tenta de novo** e fecha o conflito sozinha quando o bloco entra 🟡; um conflito também fecha se o evento some do feed. Não há botão de "ignorar" nesta fase 🟡.
4. **Calendário desatualizado.** Um calendário sem sucesso há mais de 2 h aparece em "Hoje" ("Calendário do Booking do quarto 101 sem sincronizar desde 14:05") e na tela do quarto. Recém-cadastrado, só alerta depois da primeira tentativa.
5. **Exportação** (`GET /ical/<token>.ics`, rota pública):
   - um link **por quarto e por canal de destino** 🟡 (`BOOKING`, `AIRBNB`, `OTHER`): o `.ics` não sabe quem o lê, então o hotel cola no Booking o link "para o Booking", e assim por diante;
   - traz as ocupações **ativas** do quarto, de hoje −30 dias até +2 anos 🟡: estadias, bloqueios de manutenção e bloqueios `EXTERNAL` **de outros canais** (um bloqueio do Airbnb vai para o Booking). Os bloqueios importados **do mesmo canal** do link ficam de fora, para não criar eco;
   - cada evento: `UID` estável (`<occupancyId>@phzm`), `DTSTART;VALUE=DATE`, `DTEND;VALUE=DATE` (exclusivo), `SUMMARY:Indisponível`, sem nome, telefone ou código da reserva;
   - `Content-Type: text/calendar; charset=utf-8`, `Cache-Control: no-store`;
   - token inválido ou rotacionado: 404 igual ao de inexistente;
   - rate limit por IP e por token 🟡 (60/min por IP, como a busca pública).
6. **Jobs** (worker):
   - `ical.sync`, cron a cada 15 min: descobre os hotéis pelo papel owner (como os outros jobs) e sincroniza cada calendário, um por vez por hotel, com erro de um feed sem derrubar os outros. Singleton por execução.
   - **"Sincronizar agora"** roda a importação **no próprio servidor web**, na hora (a web nunca importa o pg-boss). Limite de 1 por minuto por calendário 🟡.
   - O restante do roadmap: a limpeza de rate limit já existe (`system.purge-rate-limit`). A sugestão de **não comparecimento** vira um cartão em "Hoje", calculado na leitura ("Chegadas de hoje sem check-in depois das 18:00"), sem job 🟡: a regra já está em `noShowBlocker`, e um job só repetiria o mesmo cálculo.

## Fora do escopo (anti-objetivos)

- Nunca apagar, mover ou cancelar uma reserva local por causa de um calendário externo (D10).
- Nada de API de channel manager (Booking Connectivity, Airbnb API): só iCal.
- Nada de importar preço, hóspede ou valor do iCal. O bloqueio externo não tem receita (§ dashboard da Fase 5).
- WhatsApp (Fase 5).

## Segurança

- **SSRF:** só `https:` 🟡. Para o E2E e o desenvolvimento, `ICAL_ALLOW_INSECURE=1` libera `http:` e o loopback, e é ignorada em produção (mesma regra do `MP_FAKE`: só com `APP_URL` local). O host é resolvido por DNS antes da conexão, e qualquer IP privado, de loopback, link-local, CGNAT ou multicast (v4 e v6) é recusado; a conexão usa o IP já checado 🟡 (evita DNS rebinding). Sem seguir redirecionamento para outro host 🟡 (até 3 redirecionamentos, cada um checado de novo). Timeout de 10 s e corpo máximo de 2 MB.
- A URL de importação é um segredo (dá acesso ao calendário do hotel na OTA): guardada cifrada com `sealSecret` e nunca devolvida ao cliente inteira; na tela, só o domínio.
- **Chave de cifra:** a URL usa a mesma chave da 3B. Decisão 🟡: `PAYMENTS_ENCRYPTION_KEY` passa a ser obrigatória também para cadastrar calendário; sem ela, a tela explica que falta configurar. (Renomear para `ENCRYPTION_KEY` fica para a Fase 6, com rotação.)
- O token de exportação tem 32 bytes aleatórios (base64url). Como o hotel precisa ver o link de novo, ele é guardado **cifrado** (`sealSecret`), com uma coluna à parte com o **hash SHA-256** 🟡, que é o que a rota procura (sem decifrar nada).
- A rota pública acha o quarto por uma função `SECURITY DEFINER` que recebe o hash e devolve só `tenant_id` e `room_id` (§3 da spec geral), e depois lê pelo `withTenant`.
- RLS ENABLE+FORCE nas tabelas novas, FKs compostas com o tenant, `tenantId` explícito em toda consulta.

## Modelo de dados

- `IcalFeed` (`ical_feed`): `id`, `tenantId`, `roomId`, `channel` (`BOOKING`/`AIRBNB`/`OTHER`), `urlEnc`, `urlHost` (para mostrar), `urlHash` (SHA-256 da URL normalizada), `lastSyncAt?`, `lastSuccessAt?`, `lastError?` (código, traduzido na tela), `createdByUserId`, `createdAt`. Único por (`tenantId`, `roomId`, `urlHash`) 🟡 para não cadastrar o mesmo link duas vezes.
- `IcalExportToken` (`ical_export_token`): `tenantId`, `roomId`, `channel`, `tokenEnc`, `tokenHash` (único global, é o que a rota procura), `createdAt`. Único por (`tenantId`, `roomId`, `channel`). Criado sob demanda na primeira vez que a tela é aberta 🟡.
- `Block`: ganha `icalFeedId?` (FK composta; `ON DELETE RESTRICT` — remover o calendário remove antes os blocos dele, na mesma transação) e único (`tenantId`, `icalFeedId`, `externalUid`).
- `SyncConflict` (`sync_conflict`): `id`, `tenantId`, `icalFeedId`, `externalUid`, `startDate`, `endDate`, `conflictingStayId?`, `status` (`OPEN`/`RESOLVED`), `resolution?` (`SYNCED`, `EVENT_REMOVED`, `FEED_REMOVED`), `createdAt`, `resolvedAt?`. No máximo um aberto por (`icalFeedId`, `externalUid`).
- Remover um calendário: remove os blocos dele, desativa as ocupações e fecha os conflitos (`FEED_REMOVED`), numa transação, com audit `ical.feed_removed`.

## Datas

- `VALUE=DATE` (o caso do Booking e do Airbnb): usa as datas como estão; `DTEND` é exclusivo (dia da saída).
- Data-hora (`20261220T140000Z` ou com `TZID`): converte para a data **no fuso do hotel** 🟡; `DTEND` às 00:00 conta como o próprio dia (exclusivo).
- Sem `DTEND`: um dia (`DTSTART + 1`). `DTEND <= DTSTART`: ignora o evento.
- Eventos inteiramente no passado (fim antes de hoje no fuso do hotel) são ignorados, e os blocos passados não são removidos 🟡 (histórico do mapa).
- Parse próprio, pequeno e testado, sem biblioteca 🟡: desdobra linhas (RFC 5545 §3.1), lê só `BEGIN/END:VEVENT`, `UID`, `DTSTART`, `DTEND`, `STATUS` e `SUMMARY` (o resumo é descartado). Evento sem `UID`: usa o hash de `DTSTART|DTEND` como UID 🟡.
- Limite de 2 000 eventos por feed 🟡; acima disso, falha com `TOO_MANY_EVENTS`.

## Abordagens consideradas

1. **Parse próprio + job no worker + "Sincronizar agora" no servidor web** (escolhida). Cabe no que já existe (worker com pg-boss só no worker, padrão da 3B de rede fora da transação). O parse do iCal do Booking/Airbnb é simples; uma biblioteca traria recorrência (`RRULE`), fusos e dependência que essas OTAs não usam.
2. **Biblioteca de iCal (ex.: `node-ical`).** Parse mais completo, mas mais superfície para manter, e ainda assim a proteção de SSRF e o diff seriam nossos. Fica como saída se um canal real usar `RRULE`.
3. **Sincronizar só quando alguém abre o mapa.** Sem worker, mas o calendário ficaria velho justamente à noite, quando ninguém olha; contraria o "a cada 15 min" da D10.

## O que fica para o construtor

- O desenho exato do cartão de "Hoje" e da seção do quarto, no padrão visual atual (alvos de 44 px, status nunca só por cor, textos em pt-BR no tom acolhedor).
- O nome das mensagens de erro, a partir dos códigos (`TIMEOUT`, `HTTP_404`, `TOO_LARGE`, `NOT_ICAL`, `BLOCKED_HOST`, `TOO_MANY_EVENTS`).
- O E2E sobe um servidor de `.ics` local (com `ICAL_ALLOW_INSECURE=1`) para testar importação, conflito e exportação de ponta a ponta.

## Verificação

`pnpm format:check`, `pnpm lint`, `pnpm typecheck`, `pnpm test`, `pnpm build`, `npx playwright test` e `pnpm db:drift`, como no `AGENTS.md`. Testes de unidade do parse, das datas e do bloqueio de IP; de integração do diff, dos conflitos, da exportação sem eco e do isolamento entre hotéis; E2E de cadastrar, sincronizar, ver o bloco no mapa e copiar o link.
