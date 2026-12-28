# Fase 5B: documentos do hóspede, dados sensíveis, WhatsApp e FNRH

Status: aprovado por delegação (o dono do produto pediu, em 2026-12-02, que as decisões sejam
tomadas sem perguntar). Decisões tomadas sem pergunta estão marcadas com 🟡 e podem ser revistas.
O que depende da homologação da FNRH ou da aprovação da Meta está marcado com 🟡 **a validar**.

Fontes usadas: spec geral (`2026-12-01-phzm-hotel-design.md`, §6, §9.6, §9.7, §11, §12, §14,
§15), spec 5A (`2026-12-16-fase-5a-operacao-design.md`), spec 3B (decisão 6: o web não usa
pg-boss), manual da API FNRH v2.1 (09/03/2026), copiado em
`docs/superpowers/refs/fnrh-api-v2.1-manual-2026-03-09.pdf`, e o swagger público de homologação,
copiado em `docs/superpowers/refs/fnrh-api-v2-swagger-2026-12-22.json`. Documentação da WhatsApp Cloud API
(Graph API v25 a v27) e do Cloudflare R2 (URLs pré-assinadas, `aws4fetch`).

## 1. Intenção e porquê

A 5A deu ao hotel a ficha no formato da FNRH, o pré-check-in por link e a LGPD, mas deixou de
fora tudo o que depende de conta externa. A 5B fecha essas três frentes:

1. **Documentos do hóspede e dados sensíveis.** Foto do documento (frente e verso, ou passaporte)
   no balcão e no pré-check-in, e raça e deficiência, que a FNRH v2 pede como opcionais. Funciona
   no piloto **já**, sem conta externa: os arquivos ficam no disco da VM.
2. **WhatsApp.** Confirmação da reserva, lembrete de chegada, link de pagamento e link do
   pré-check-in pelo número oficial do Phzm (D4), com status de entrega. E-mail segue em
   paralelo.
3. **FNRH.** A ficha vai sozinha para o governo no check-in e no check-out, com status por
   hóspede, e os dados dos pré-check-ins feitos no gov.br preenchem a ficha local.

A ficha da 5A guarda códigos provisórios que **não batem** com os oficiais (gênero, motivo,
transporte, tipo de documento). A 5B troca a fonte dos domínios pelos valores da API e migra o
que já foi gravado.

**Regra de ouro 🟡:** as três frentes são entregues completas, com clientes falsos injetáveis
(o padrão `MpClient`/`FakeMp`/`getMpClient`/`setMpClientForTests` e a env `MP_FAKE`). Cada uma
fica "desligada", com um aviso claro de "não configurado", até existirem as credenciais reais
(storage, Meta, chave FNRH do hotel). Nada quebra sem credenciais. O teste real (templates da
Meta, homologação da FNRH) é um checklist manual fora da CI.

**Ordem de entrega no plano:** (1) documentos + dados sensíveis + acompanhantes + domínios
oficiais, (2) WhatsApp e e-mail, (3) FNRH, (4) retenção. A correção do E2E intermitente do iCal
entra como primeira tarefa, por ser pequena e destravar a CI.

## 2. Objetivos, não objetivos e anti-objetivos

**Objetivos**

1. A recepção fotografa ou anexa o documento do hóspede no celular. O hóspede pode anexar no
   pré-check-in. Ver o documento exige permissão e cada visualização fica na auditoria.
2. Raça e deficiência são coletadas só se o hóspede quiser, com consentimento próprio, cifradas,
   invisíveis para a Limpeza, com cada leitura auditada.
3. Cada hóspede da reserva tem ficha, inclusive acompanhantes e menores (a FNRH exige uma ficha
   por pessoa).
4. O hóspede que autorizou recebe pelo WhatsApp a confirmação, o lembrete (ou o link do
   pré-check-in, se a ficha estiver incompleta) e, quando a recepção pedir, o link de pagamento.
   Quem tem e-mail recebe o mesmo por e-mail.
5. A recepção vê, na ficha da reserva, o que foi enviado e se chegou. Falhas aparecem em "Hoje".
6. Com a chave FNRH do hotel configurada, o check-in envia as fichas ao governo e o check-out
   envia a saída. Cada envio tem status visível e pode ser reenviado. No-show e cancelamento não
   são informados na 5B: a reserva só existe para o governo depois do check-in (§5.3.3).
7. Os pré-check-ins feitos no gov.br preenchem os campos vazios da ficha local.
8. Os domínios da ficha vêm da API da FNRH (com valores oficiais semeados), e os códigos antigos
   da 5A são migrados.
9. O hotel escolhe por quanto tempo guarda as fotos de documento e, se quiser, a anonimização
   automática depois de N anos.

**Não objetivos (ficam para depois)**

- Número de WhatsApp próprio por hotel (Embedded Signup da Meta). O modelo de dados já guarda o
  número remetente por mensagem, para isso caber depois.
- Caixa de entrada de conversas no painel. Respostas ao número do Phzm recebem só a resposta
  automática com o WhatsApp do hotel.
- OCR do documento, leitura de MRZ, reconhecimento facial.
- Antivírus nos uploads (os tipos aceitos são só imagem e PDF, conferidos pelos bytes).
- Tela de leitura do `audit_log` (a auditoria é gravada; a tela fica para outra fase 🟡).
- Rotação da chave mestra de cifra (a 5B só prepara o selo versionado, §5.1.4).
- Cobrança do custo do WhatsApp por plano (a 5B só registra a categoria de preço).
- Informar no-show e cancelamento à FNRH, e registrar a reserva no governo antes do check-in
  (caminho `/reservas`). Voltam se a homologação adotar `/reservas` para reservas futuras.
- Vincular ao registro o `hospede_id` de um pré-check-in feito no gov.br (`vincular-hospede`). A
  5B só copia os dados para a ficha local (§5.3.6).
- `/admin/integracoes`, o script `pnpm storage:copy` (entra quando o R2 for contratado), o
  `WHATSAPP_WABA_ID` e o filtro "FNRH com pendência" na lista de reservas. Os contadores em Hoje,
  na ficha e em Configurações cobrem a visibilidade.

**Anti-objetivos (seria fracasso mesmo funcionando)**

- Documento ou dado sensível acessível por URL pública, por link que sobrevive ao fim da sessão
  ou por qualquer papel sem `guests.view_documents`.
- Telefone, CPF, conteúdo de mensagem, payload da FNRH ou chave de objeto em log, Sentry ou
  metadados de auditoria.
- Check-in travado porque o governo está fora do ar ou a ficha está incompleta.
- Mensagem mandada a quem não autorizou o WhatsApp, ou repetida porque o worker reiniciou.
- Hotel sem credencial vendo erro técnico em vez de "ainda não configurado".
- Anonimização que deixa foto de documento no disco ou no bucket.

## 3. Restrições

- `withTenant` (RLS) em toda leitura e escrita de dados de hotel. Zod em toda fronteira: actions,
  rotas, webhook da Meta, respostas da FNRH e da Meta, linhas lidas do outbox pelos jobs.
- `recordAudit` em toda escrita relevante e em todo acesso a documento ou dado sensível, com
  metadados só de ids, códigos e nomes de campo, nunca valores.
- Dinheiro em centavos. Datas de estadia como data local no fuso do hotel; horários enviados à
  FNRH em ISO 8601 UTC.
- Permissões existentes, sem papel novo e sem ação nova (§6.4).
- Mobile primeiro: alvos de 44 px, sem rolagem lateral. O helper `expectMobileFriendly` ainda não
  existe (hoje cada E2E confere o `scrollWidth` inline): a primeira tarefa da frente de documentos
  o cria em `tests/e2e/support/` e os E2E novos o usam.
- Route handlers do painel que escrevem ou têm efeito (upload, visualização de documento) não têm
  a conferência de origem embutida das Server Actions. Eles chamam `assertSameOrigin(request)`
  (`src/server/http/same-origin.ts`): `Origin` igual ao de `APP_URL`, ou `Sec-Fetch-Site:
  same-origin`; senão 403 sem tocar no banco. O GET de visualização recusa `Sec-Fetch-Site:
  cross-site`. O cookie de sessão do Better Auth continua `SameSite=Lax` ou mais restrito.
- Seeds e testes que inserem `reservation` por SQL cru (`tests/e2e/support/map-seed.ts`,
  `booking-schema`, `fase5a-schema`, `mp-connection`, `mp-schema`, `occupancy-constraint`) não
  gravam `reservation_guest`. Isso é coberto pelo helper `reservationGuests` (§5.2.1), então esses
  seeds não precisam mudar.
- Migração única e não destrutiva: tabelas novas, colunas opcionais ou com default. A troca dos
  códigos de domínio é um `UPDATE` de dados com mapa explícito, e o que não tem equivalente fica
  como está (§5.4.3).
- O web nunca recebe `DATABASE_URL_OWNER` e nunca chama o pg-boss. "Enfileirar" = gravar uma
  linha de caixa de saída (outbox) na mesma transação do evento; o worker varre (3B, decisão 6).
- HTTP externo nunca dentro de transação: o job lê, chama o provedor fora da transação e grava o
  resultado numa transação nova.
- Testes de isolamento RLS para cada tabela nova; toda action nova em
  `tests/integration/actions-auth.test.ts`; tabelas novas em `deleteTenantAsOwner`
  (`tests/setup/factories.ts`) e `resetHotel` (`tests/e2e/support/map-seed.ts`), filho antes de
  pai.
- Next.js 16: Server Actions têm limite de 1 MB de corpo (`serverActions.bodySizeLimit`,
  conferido em `node_modules/next/dist/docs/01-app/03-api-reference/05-config/01-next-config-js/serverActions.md`).
  O projeto não tem `proxy.ts`, então o limite de 10 MB do `proxyClientMaxBodySize` não se
  aplica. Upload de documento usa route handler com `readLimited`, não Server Action (§5.1.3).

## 4. Abordagens consideradas

**Storage dos documentos.**

- **A. Interface `ObjectStorage` com dois drivers, disco local e S3-compatível (escolhida) 🟡.**
  O piloto não tem R2. Disco local num volume docker basta para um hotel com poucos documentos
  por dia, simplifica a LGPD (um lugar só) e não custa nada. O driver S3 serve ao R2 (e ao
  Railway, onde um volume não pode ser montado no web e no worker ao mesmo tempo). Trocar de
  driver não muda o esquema.
- B. Só R2. Exige cartão e conta antes do piloto usar documentos. Descartada por ora.
- C. Arquivo no Postgres (`bytea`). Simples, entra no backup, mas incha o banco e o `pg_dump`
  diário. Descartada.

**Cifra dos arquivos 🟡.** Os bytes são cifrados pela aplicação (AES-256-GCM) antes de ir ao
driver, nos dois drivers. Assim o backup do volume e o bucket só guardam bytes cifrados, e um
vazamento do bucket não expõe documentos. Consequência: o arquivo sempre passa pelo servidor
(para decifrar), então **não há URL pré-assinada para o navegador**: a visualização é uma rota
autenticada que confere a permissão, audita e devolve os bytes (§5.1.5). Isso troca a "URL
pré-assinada de 60 s" da spec geral §12 por algo mais restrito: o link nunca funciona fora da
sessão.

**SDK S3 ou assinatura própria 🟡.** Usar `aws4fetch` (assinatura SigV4 sobre `fetch`, sem
dependências, exemplo oficial da Cloudflare para R2). Motivos: segue o padrão "fetch puro" do
cliente do Mercado Pago; precisamos só de `PUT`, `GET` e `DELETE` de objeto, sem presign;
`@aws-sdk/client-s3` traz dezenas de pacotes para isso; escrever SigV4 à mão é código de
segurança que não queremos manter. Conferir a versão e a API do `aws4fetch` no Context7 antes de
codar.

**Fila de envio (WhatsApp, e-mail, FNRH).**

- **A. Tabela de caixa de saída gravada na transação do evento, varrida pelo worker a cada
  minuto (escolhida).** É o padrão da 3B (`webhook_event` + `payments.sweep`), mantém o web sem
  pg-boss e torna o envio idempotente por chave. Latência de até cerca de 1 minuto, aceitável
  para avisos e para a FNRH 🟡.
- B. `boss.send` a partir do web. Viola a decisão 6 da 3B (o web não tem a conexão owner).
- C. Chamar a API inline na action. Prende a recepção esperando a Meta ou o governo e perde o
  envio se o processo cair.

**Acompanhantes 🟡.** Tabela `ReservationGuest` ligando a reserva a cada `Guest` (principal e
acompanhantes), e não `StayGuest` por quarto como na spec geral. Motivo: a FNRH registra por
reserva (`numero_reserva` com a lista `dados_hospede`), a reserva de grupo é uma reserva só
(decisão aprovada), e a 5A já trata a ficha por reserva. O quarto de cada acompanhante não é
pedido pela FNRH.

**FNRH: `/hospedagem/registrar` sempre 🟡 a validar.** Registrar a hospedagem inteira com
`POST /hospedagem/registrar` (uma chamada cria reserva e hóspedes já com
`situacao_hospede = CHECKIN_REALIZADO`, ou `CHECKOUT_REALIZADO` se a saída já aconteceu). Não há
caminho por `/reservas` na 5B: o pré-check-in do gov.br só preenche a ficha local (§5.3.6) e o
hóspede entra no `REGISTER` como os outros. O único uso de `/reservas` é incluir um acompanhante
cadastrado depois do registro (`ADD_GUEST`) e ler os ids quando o registro já existe
(`CONFLICT`). 🟡 **a validar**: se o governo duplica a pessoa quando ela fez pré-check-in no gov.br
e depois vem pelo `REGISTER`. Se duplicar, o vínculo por `hospede_id` volta numa fase seguinte. A
primeira tarefa da frente FNRH é conferir isso em homologação.

## 5. Design

### 5.1 Documentos do hóspede

#### 5.1.1 Storage

- Módulo `src/server/storage/`:
  - `storage.ts`: `interface ObjectStorage { put(key: string, bytes: Uint8Array): Promise<void>;
    get(key: string): Promise<Uint8Array | null>; delete(key: string): Promise<void>;
    check(): Promise<void> }` e `class StorageError` com `code: 'NOT_CONFIGURED' | 'UNAVAILABLE'
    | 'NOT_FOUND'`, mensagem só com o código.
  - `disk-storage.ts`: `class DiskStorage implements ObjectStorage`. Raiz em `STORAGE_DIR`
    (padrão `/data/uploads`). Escrita atômica (arquivo temporário + `rename`), permissão `0600`,
    diretórios por prefixo do tenant. A chave passa por `assertObjectKey(key)` (comum aos
    drivers): duas partes, cada uma um UUID estrito
    (`^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$`). Depois de
    `path.resolve(root, key)`, o resultado precisa começar com `root + path.sep`. Leitura e
    escrita não seguem link simbólico (`O_NOFOLLOW`, ou `lstat` antes). `check()` grava e apaga um
    arquivo de teste.
  - Só no `DiskStorage`: `listKeys(): AsyncIterable<{key, mtime}>` (para o expurgo de órfãos) e
    piso de espaço livre: `put` recusa com `UNAVAILABLE` quando o volume tem menos de 2 GB livres
    (`fs.statfs`) 🟡, porque no piloto o volume divide o disco com o Postgres. O alerta no Sentry
    leva só o código.
  - `s3-storage.ts`: `class S3Storage implements ObjectStorage` com `aws4fetch`
    (`AwsClient`, `service: 's3'`, `region: S3_REGION ?? 'auto'`), URL path-style
    `${S3_ENDPOINT}/${S3_BUCKET}/${key}` (chave conferida por `assertObjectKey`), timeout de 15 s com `AbortSignal.timeout`, `404` vira
    `null` no `get`, `DELETE` de chave inexistente não é erro.
  - `memory-storage.ts`: `class MemoryStorage` com `objects: Map<string, Uint8Array>`, para
    testes e E2E.
  - `get-storage.ts`: `getStorage(): ObjectStorage | null`, `storageConfigured(): boolean`,
    `setStorageForTests(s: ObjectStorage | null)`. Ordem: override de teste; `MemoryStorage` do
    processo com `STORAGE_FAKE=1` (mesma trava de produção do `MP_FAKE`: só fora de produção ou
    com `APP_URL` local); `STORAGE_DRIVER=disk` → `DiskStorage`; `STORAGE_DRIVER=s3` →
    `S3Storage`; nada → `null` ("não configurado").
- Chave do objeto: `<tenantId>/<documentId>` (uuid aleatório). Sem nome de arquivo, sem extensão,
  sem dado pessoal.
- Extrair `appUrlIsLocal()`/`fakeAllowed(flag)` para um helper comum em `src/env.ts` (hoje
  duplicado em `get-client.ts` e em `icalInsecureAllowed`) e usar nos quatro fakes (MP, storage,
  WhatsApp, FNRH).

#### 5.1.2 Modelo `GuestDocument`

Tabela `guest_document` (campos em §6). Pontos de comportamento:

- `kind`: `FRONT` (frente), `BACK` (verso), `PASSPORT`, `OTHER` (ex.: certidão de menor).
- `guestId` opcional: no pré-check-in o arquivo sobe antes de o acompanhante existir. Nesse caso
  a linha guarda `preCheckinId`, `slot` (índice do hóspede no formulário, 0 = principal) e
  `uploadTokenPrefix` (os primeiros 16 caracteres do `tokenHash` do link usado). No envio do
  formulário, só os documentos do token atual são ligados aos `Guest`.
- **Link reemitido:** `issuePrecheckinLink` mantém o id do `pre_checkin` e troca só o hash.
  Na mesma transação da reemissão, os documentos ainda soltos daquele pré-check-in são marcados
  `deletedAt` com `ORPHAN`. Um arquivo subido com um link vazado nunca chega ao hóspede.
- **Órfão** é o documento sem `guestId` cujo pré-check-in já foi enviado (o slot não foi usado),
  venceu (`expiresAt < now`), teve o link reemitido ou foi apagado. O prazo de 24 h não vale para
  essas linhas: o link dura dias e o hóspede pode enviar o formulário depois de anexar.
- A FK `pre_checkin_id` é `ON DELETE SET NULL` (a anonimização apaga o `pre_checkin`).
- `mime` (`image/jpeg`, `image/png`, `image/webp`, `application/pdf`), `sizeBytes`, `sha256`
  (do conteúdo em claro, calculado no servidor), `uploadedByUserId?` (null = hóspede),
  `consentVersion` (`DOCUMENTS_CONSENT_VERSION`).
- Exclusão em dois passos: a transação marca `deletedAt` (e o motivo `deleteReason`:
  `MANUAL`, `RETENTION`, `ANONYMIZED`, `ORPHAN`); o job `documents.purge` apaga o objeto depois
  e marca `purgedAt`, limpando `storageKey` e `sha256`. A linha fica como registro de que existiu.
- Limite de 6 documentos ativos por hóspede 🟡. No pré-check-in, cada `(slot, kind)` substitui
  o anterior (o antigo vira `ORPHAN`), e o pré-check-in tem teto de 3 documentos ativos por slot e
  60 MB somados, conferido sob `lockReservation` 🟡.

#### 5.1.3 Upload

- **Rota do painel:** `POST /<hotel>/reservas/<code>/documentos?guest=<guestId>&kind=<KIND>`
  (`src/app/(app)/[tenantSlug]/reservas/[code]/documentos/route.ts`), ao lado da `dados/route.ts`
  que já existe. Exige `frontdesk.operate` (permitido com hotel suspenso, como a ficha),
  `assertSameOrigin` (§3) e `consent=1` na query (a recepção declara que o hóspede autorizou).
- **Rota pública:** `POST /pre-checkin/<token>/documentos?slot=<n>&kind=<KIND>&consent=1`
  (`src/app/pre-checkin/[token]/documentos/route.ts`). Resolve o token por `precheckin_lookup`.
  Recusa se o pré-check-in já foi enviado ou venceu (mesmo 404 da página). Rate limit com
  `consumeRateLimit`: 20 uploads por 10 min por token e 30 por 10 min por IP 🟡. `slot` validado
  por Zod em `0..(limite − 1)` (limite da §5.2.1). Para slot de acompanhante adulto, exige também
  `companionAuthorized=1` (a caixa "Este acompanhante autorizou o envio", por slot); sem ela, o
  upload é recusado.
- **Parâmetros:** `guest`/`slot`, `kind`, `consent` (e `companionAuthorized`) vêm na query e são
  validados juntos por um schema Zod. `consent` precisa ser `1`.
- **Corpo:** os bytes crus do arquivo (não multipart), com o `Content-Type` do arquivo. Leitura
  com `readLimited` extraído para `src/server/http/read-limited.ts` (hoje duplicado nas rotas do
  MP), que passa a devolver **`Uint8Array | null`** (bytes, nunca texto: decodificar corromperia
  imagem e PDF). As rotas de webhook do MP decodificam com `TextDecoder` depois. Até 10 MB; acima
  disso, 413 com "Arquivo grande demais. O limite é 10 MB.".
- **Sequência no servidor** (HTTP externo nunca dentro de transação, §3):
  1. Fora de transação: ler os bytes, conferir o tipo pelos primeiros bytes (JPEG `FF D8 FF`, PNG
     `89 50 4E 47`, WebP `RIFF....WEBP`, PDF `%PDF-`), que precisa bater com o `Content-Type`.
  2. Transação curta: hóspede pertence à reserva e não está anonimizado, limites (6 por hóspede;
     teto do pré-check-in).
  3. Fora de transação: gerar o id, cifrar (§5.1.4) e `storage.put`. Se o `put` falhar, nada é
     gravado.
  4. Transação com `lockReservation` (a mesma trava da ficha e da anonimização): repete as
     checagens do passo 2 e grava a linha (e marca `ORPHAN` o documento substituído). Se recusar
     ou falhar, o objeto fica sem linha e o expurgo o remove (no disco, `listKeys` com mtime de
     mais de 1 h e sem linha, para não pegar um `put` cuja linha ainda não foi gravada; no S3 o
     caso é raro e aceito 🟡).
- **No navegador:** `<input type="file" accept="image/jpeg,image/png,image/webp,application/pdf"
  capture="environment">` (no iPhone, a foto HEIC vira JPEG sozinha com esse `accept`). Imagens
  acima de 2,5 MB ou 2.400 px são reduzidas num canvas para JPEG qualidade 0,85 antes do envio 🟡
  (fotos de celular ficam legíveis e o envio funciona em 4G). PDF vai como está. A
  `Permissions-Policy: camera=()` não atrapalha o `<input capture>` e continua.
- Auditoria: `guest.document_uploaded` `{documentId, guestId|slot, kind, mime, sizeBytes}`
  (ator null quando é o hóspede).

#### 5.1.4 Cifra

- `src/server/security/secrets.ts` ganha, sem mexer no `sealSecret`/`openSecret` atuais:
  - `deriveKey(purpose: 'documents' | 'sensitive' | 'credentials' | 'messages' | 'lookup')`: HKDF
    SHA-256 sobre `PAYMENTS_ENCRYPTION_KEY` com `info = "phzm/<purpose>/v1"` 🟡. Nenhuma env nova
    de chave; o rótulo "payments" no nome da env fica como dívida documentada no `.env.example`.
  - `sealBound(plain: string, purpose, aad: string): string` e `openBound(sealed, purpose, aad)`:
    AES-256-GCM com **AAD** (ex.: `<tenantId>:<guestId>`), saída com prefixo de versão `v1.`.
    Um selo copiado para outra linha ou outro hotel não abre.
  - `sealBytes(bytes, aad): Uint8Array` e `openBytes(bytes, aad)`: mesmo esquema para arquivos,
    com cabeçalho de versão de 1 byte. AAD = `<tenantId>:<documentId>`.
  - `lookupHash(value: string): string`: HMAC-SHA256 com a chave `lookup`, para buscar CPF e
    telefone sem guardar em claro.
- Usam `sealBound`: `GuestSensitive`, `FnrhConnection` (usuário, chave, CPF do solicitante),
  `MessageLog.paramsEnc`. Os campos `*Enc` da 5A continuam com `sealSecret`.

#### 5.1.5 Visualização

- Rota `GET /<hotel>/reservas/<code>/documentos/<id>` (`.../documentos/[id]/route.ts`). Exige
  `guests.view_documents` (permitido com hotel suspenso) e `assertSameOrigin` (recusa
  `Sec-Fetch-Site: cross-site`). Grava `guest.document_viewed` `{documentId, guestId, kind}`
  **antes** de ler o objeto; decifra; responde com `Content-Type` do banco,
  `Cache-Control: private, no-store` e `X-Content-Type-Options: nosniff`. Documento apagado, de
  outro hotel ou de outra reserva: 404.
  - **Imagem:** `Content-Disposition: inline; filename="documento"` e
    `Content-Security-Policy: sandbox; default-src 'none'; img-src 'self'; style-src 'unsafe-inline'`.
  - **PDF:** `Content-Disposition: attachment; filename="documento.pdf"` (baixa, não abre na
    origem do painel). O Chrome e o Safari não mostram PDF inline em documento com `sandbox`, e
    tirar o `sandbox` deixaria um PDF com script rodar na origem do app.
- Na tela, a lista mostra tipo, data e quem enviou. A imagem só carrega quando a pessoa toca em
  "Ver" (abre um diálogo com `<img src>` apontando para a rota), para não gerar auditoria a cada
  carregamento da ficha. Para PDF, o diálogo mostra só "Baixar".
- Apagar documento: botão "Apagar" no diálogo, `guests.view_documents`, auditado
  `guest.document_deleted`.

#### 5.1.6 Retenção dos documentos 🟡

- `TenantSettings.documentRetentionDays` (padrão 90, de 0 a 1.825). Zero = apagar no dia
  seguinte ao check-out. O job diário `guests.retention` marca como apagados (`RETENTION`) os
  documentos de reservas que saíram (`CHECKED_OUT`, `CANCELLED`, `NO_SHOW`, `EXPIRED`) há mais
  que o prazo. Motivo: depois do envio à FNRH a foto não tem mais uso, e guardar menos é a regra
  da LGPD (necessidade).
- A tela de Configurações explica: "As fotos de documento são apagadas N dias depois da saída. As
  cópias de segurança são apagadas em até 14 dias depois disso."

#### 5.1.7 Documentos no pré-check-in (`precheckin_documents`)

- `OFF`: a seção não aparece. `OPTIONAL` (padrão): aparece, e enviar sem foto é aceito.
- `REQUIRED` 🟡: cada hóspede com 18 anos ou mais na data de entrada precisa de `PASSPORT` ou de
  `FRONT` + `BACK`. Conferido em `submitPrecheckin`, que recusa com o código `DOCUMENTS_REQUIRED`
  e o texto "Falta a foto do documento de {nome}." Menores não precisam.
- Sem storage (`getStorage() === null`), o modo vale `OFF` para qualquer configuração e a seção
  some do formulário. A tela de Configurações mostra "Documentos não disponíveis neste servidor"
  no lugar da escolha.

### 5.2 Acompanhantes e dados sensíveis

#### 5.2.1 `ReservationGuest`

- Tabela `reservation_guest`: `reservationId`, `guestId`, `isPrimary`, `guardianGuestId?`
  (responsável, quando menor), `position` (ordem), `fnrhHospedeId?`, `fnrhExcludedAt?` e
  `fnrhExcludedReason?` (a recepção marcou "Não enviar este hóspede ao governo", §5.3.3),
  `fnrhCheckedOutAt?` (a saída deste hóspede já foi informada), `createdAt`. Únicos:
  `(tenantId, reservationId, guestId)` e um índice único parcial de um principal por reserva.
- Backfill na migração: uma linha `isPrimary = true` por reserva, a partir de
  `Reservation.guestId`. `Reservation.guestId` continua sendo o principal (nada muda para o
  resto do código).
- Toda criação de reserva (`createReservationCore`) passa a gravar a linha do principal.
- **Reservas sem a linha do principal** (seeds e testes que inserem `reservation` por SQL cru):
  todo código que lista hóspedes da reserva usa o helper
  `reservationGuests(tx, tenantId, reservationId)`, que une `reservation_guest` com
  `Reservation.guestId` e trata este como principal quando falta a linha. `getFicha`,
  `reconcileFnrh`, `buildRegisterBody`, a LGPD e os jobs de mensagens nunca leem
  `reservation_guest` direto 🟡.
- Limite: `adults + children` somados de todas as estadias da reserva, **contando o principal**.
- `ficha.ts` é generalizado: `writeFicha(tx, tenantId, reservationId, guestId, parse, opts)`
  com guestId explícito; `getFicha` devolve a lista de hóspedes com o status de cada ficha.
  `fichaStatus` passa a ser calculado por hóspede; o menor exige `guardianGuestId` **ou**
  `guardianDocument` (o documento do responsável, como na 5A). `writeFicha` grava também
  `cpfLookup`/`passportLookup` e, no fim, chama `reconcileFnrh` (§5.3.3).
- `fichaSchema` (hoje um objeto estático importado também no cliente) vira fábrica:
  `fichaSchemaFor(domains)` e `completeFichaSchemaFor(domains, checkIn)`, validando contra os
  códigos ativos recebidos. Quem chama: `readFicha`/`saveFicha` do balcão, a action do
  pré-check-in e a importação do gov.br. O cliente recebe as opções por props e monta o mesmo
  schema.
- Recepção: na ficha da reserva, "Adicionar acompanhante" (`frontdesk.operate`) abre a mesma
  ficha vazia; remover acompanhante só antes de qualquer envio à FNRH daquele hóspede.
  Auditoria `guest.companion_added` / `guest.companion_removed`.
- Pré-check-in: o formulário ganha "Adicionar acompanhante", cada um com os mesmos campos
  (`FichaFields`), e o hóspede marca quem é menor e quem é o responsável. O envio continua único
  e grava os acompanhantes na mesma transação.
- **Conciliação com o balcão 🟡.** O formulário público não mostra os acompanhantes já
  cadastrados (privacidade), só a contagem: "A reserva é para N pessoas. A recepção já cadastrou
  K." No envio, cada acompanhante do formulário é casado por `cpfLookup`/`passportLookup` com os
  hóspedes da reserva: se casar, só preenche os campos vazios daquele `Guest` (não conta no
  limite); se não casar, cria um `Guest` novo. Se os novos passarem do limite, o envio é recusado
  com "A reserva já tem todos os hóspedes cadastrados. Fale com a recepção." O principal (slot 0)
  é sempre o `Guest` da reserva.
- LGPD: `relatedGuests`, exportar e anonimizar passam a considerar todos os hóspedes da reserva
  (o principal continua sendo o ponto de partida; acompanhantes aparecem na lista para marcar).

#### 5.2.2 `GuestSensitive`

- Tabela `guest_sensitive`, 1:1 com `Guest`: `raceEnc?`, `disabilityEnc?`, `disabilityTypeEnc?`
  (códigos FNRH `raca_id`, `deficiencia_id`, `tipo_deficiencia_id`, cifrados com
  `sealBound(..., 'sensitive', tenantId:guestId)`), `consentVersion`, `consentAt`,
  `source` (`PRECHECKIN` | `DESK`), `consentedBy` (`SELF` | `GUARDIAN` | `DESK`),
  `guardianGuestId?` (quando `GUARDIAN`), `updatedAt`.
- **Quem consente (LGPD art. 11, I e art. 14 §1º).** Dado sensível exige o consentimento do
  próprio titular, ou de um dos pais ou responsável quando menor. No link público, a seção de
  sensíveis aparece só para o principal (`SELF`) e para os menores marcados como sob a
  responsabilidade dele, com a caixa "Sou o responsável legal por este menor" (`GUARDIAN`).
  Acompanhante adulto informa raça e deficiência só no balcão, com a recepção marcando o pedido
  do próprio hóspede (`DESK`).
- Coleta só com consentimento específico (`SENSITIVE_CONSENT_VERSION`, em
  `src/modules/guests/sensitive.ts`), separado do consentimento da ficha. Texto: "Quero informar
  raça e deficiência para a ficha do governo. É opcional. Só a recepção vê, e cada acesso fica
  registrado." Sem o aceite, os campos são ignorados.
- Domínios: `racas` (AMARELA, BRANCA, INDIGENA, PARDA, PRETA, NAOINFORMAR), `opcao_deficiencia`
  (SIM, NAO, NAOINFORMAR), `tipos_deficiencia` (FISICA, AUDITIVA_SURDEZ, VISUAL, INTELECTUAL,
  MULTIPLA, obrigatório se SIM), vindos do cache (§5.4).
- Painel: dentro da ficha, seção recolhida "Dados opcionais (raça e deficiência)", só para
  `guests.view_documents`. Mostra "Informado" ou "Não informado". Os valores só aparecem ao tocar
  em "Mostrar", que chama `revealSensitiveAction` e audita `guest.sensitive_viewed`. Editar:
  `frontdesk.operate` + `guests.view_documents`, com a recepção marcando "O hóspede pediu para
  informar", auditado `guest.sensitive_updated` (só nomes de campo). "Remover" apaga a linha
  (`guest.sensitive_deleted`).
- Limpeza (`housekeeping`) nunca chega a essas telas; teste de integração confirma que as actions
  recusam o papel.
- Envio à FNRH: o job lê e decifra; a auditoria do envio (`fnrh.submitted`) marca
  `hasSensitive: true`, sem uma linha de auditoria por campo.

### 5.3 FNRH

#### 5.3.1 Conexão por hotel

- Tabela `fnrh_connection` (PK `tenantId`), no molde de `MpConnection`: `userEnc`, `keyEnc`,
  `requesterCpfEnc`, `requesterCpfLast4`, `status` (`CONNECTED` | `NEEDS_RECONNECT`; desconectar
  apaga a linha), `autoSubmit` (padrão true), `lastError` (código curto), `lastCheckedAt`,
  `connectedByUserId`, `connectedAt`, `updatedAt`.
- **`cpf_solicitante` 🟡:** vem do CPF do responsável informado pelo dono ou gerente ao conectar
  ("CPF de quem responde pela ficha no hotel"). O envio é assíncrono, então não há usuário logado
  na hora da chamada. 🟡 **a validar** se o MTur aceita um CPF fixo por hotel; se exigir o
  operador real, a alternativa é um CPF por membro da equipe (fora da 5B).
- `Tenant` ganha `cnpj?` e `cadastur?` (spec geral §6), editados na mesma tela. Não são exigidos
  para enviar (a chave já identifica o estabelecimento), mas aparecem na tela e servem à Meta.
- Tela `/<hotel>/configuracoes/fnrh` (molde: `configuracoes/pagamentos`), permissão
  `settings.manage`. Estados: "Envio ao governo não disponível neste servidor" (sem
  `FNRH_BASE_URL`); "Não conectado" com o passo a passo (gerar a chave no sistema FNRH com o login
  gov.br do hotel, módulo "Chave de Acesso API's"); "Conectado" com usuário mascarado, CPF
  "termina em 1234", ambiente (homologação ou produção, pelo `FNRH_BASE_URL`), botão "Testar
  conexão", chave "Enviar sozinho no check-in", contadores de envios com erro, de pré-check-ins
  importados, sem reserva encontrada e ambíguos, e "Desconectar". Gerar nova chave no governo
  invalida a antiga: a tela avisa. A tela também avisa: "O CPF informado é enviado ao governo em
  cada ficha, como solicitante."
- Conectar: `connectFnrh(headers, slug, {user, key, requesterCpf, cnpj?, cadastur?})` valida o CPF
  (`isValidCpf`), testa fora de transação com `GET /reservas?page_number=1` (só leitura, com
  certeza autenticado e do estabelecimento; `GET /dominios/pessoas/generos` só como fallback se
  `/reservas` responder 404/405), grava cifrado e audita `fnrh.connected`. 401 do governo →
  "Usuário ou chave recusados pelo governo." Trocar a chave ou o CPF sobrescreve os selos antigos.
  Conectar (ou reconectar) chama `reconcileFnrh` nas reservas com linhas `BLOCKED`/`SEM_CONEXAO`.
- **Desconectar:** `disconnectFnrh` apaga a linha de `fnrh_connection` (usuário, chave e CPF do
  responsável saem do banco) na mesma transação em que passa as linhas `PENDING` do hotel para
  `BLOCKED` com `lastError = 'SEM_CONEXAO'`, e audita `fnrh.disconnected` sem valores. O CPF do
  responsável entra no aviso de privacidade (§5.5.2) e não entra na exportação de hóspede (não é
  dado de hóspede).
- `src/modules/fnrh/access.ts` (sem auth, para o worker): `getFnrhAccess(tenantId)` e
  `markFnrhNeedsReconnect(tenantId, reason)`, com a mesma comparação de credencial rejeitada do MP.

#### 5.3.2 Cliente

- `src/modules/fnrh/api/client.ts`: `interface FnrhClient` com `listDomain(cred, name)`,
  `testAccess(cred)`, `registerStay(cred, body)`, `findReservation(cred, numeroReserva)` (para o
  `CONFLICT`), `addGuest(cred, reservaId, body)`, `listReservationGuests(cred, reservaId)`,
  `checkinGuest(cred, hospedeId, at)`, `checkoutGuest(cred, hospedeId, at)` e
  `listPrecheckins(cred, {from, to, linked: false})`. Sem `noShowGuest`, `cancelReservation`,
  `createReservation` e `linkGuest` na 5B (§2, não objetivos). `FnrhCredential = {user, key,
  requesterCpf}`. `class FnrhError` com `code: 'UNAUTHORIZED' | 'BAD_REQUEST' | 'NOT_FOUND' |
  'CONFLICT' | 'UNAVAILABLE'` e `status`.
- `http-client.ts`: `HttpFnrhClient` com `fetch`, Basic, header `cpf_solicitante` onde o swagger
  exige, timeout de 15 s, `codeFor(status)` como no MP. Respostas validadas por Zod
  (`schemas.ts`, escritos a partir do swagger copiado no repositório). Erros nunca carregam o
  corpo enviado nem o recebido; o detalhe de validação do governo (400) vira um código curto
  `FNRH_400_<campo>` só quando `<campo>` está numa lista fechada (`FNRH_FIELDS`, os nomes de
  propriedade do swagger copiado); qualquer outra coisa vira `FNRH_400`. Assim um valor (um CPF,
  por exemplo) que o governo devolva na mensagem nunca chega ao audit nem ao Sentry. Teste
  unitário com um corpo de erro que contém um CPF.
- `fake-client.ts`: `FakeFnrh` em memória (domínios fixos, ids sequenciais com `idBase`,
  `calls`, `callsTo`, `failNext(code)`, `addPrecheckin(...)` para cenários).
- `get-client.ts`: `getFnrhClient()`, `setFnrhClientForTests()`, `fnrhAvailable()` (=
  `FNRH_BASE_URL` presente ou fake ativo com `FNRH_FAKE=1`).
- 🟡 **a validar** em homologação (divergências entre swagger e PDF): se
  `POST /reservas/{id}/hospedes` aceita `situacao_hospede` ou precisa do `PATCH .../checkin`
  depois (o `ADD_GUEST` faz os dois passos se preciso); paginação de `/reservas` (20 por página, página inicial 1) e `/fichas`
  (página inicial 0); formato do erro 400; se `cidade_id` é o código IBGE de 7 dígitos como
  número (padrão adotado, é o que a 5A já grava em `cityCode`); se os endpoints de domínio exigem
  Basic.

#### 5.3.3 Envio por fila: `FnrhSubmission`

- Tabela `fnrh_submission` (campos em §6). Operações (`FnrhOperation`): `REGISTER` (reserva
  inteira), `ADD_GUEST` (acompanhante cadastrado depois do registro: inclui e faz o check-in dele)
  e `CHECKOUT` (saída de um hóspede já registrado). `guestId` é null no `REGISTER`. Sem
  `NO_SHOW`, `CANCEL`, `LINK_GUEST` ou `CHECKIN` separado na 5B: a reserva só existe para o
  governo depois do check-in, então no-show e cancelamento nunca têm o que informar (§2).
- Status (`FnrhSubmissionStatus`): `PENDING` → `PROCESSING` → `SENT`, ou `FAILED` (desistiu
  depois das tentativas, ou erro permanente), `BLOCKED` (esperando algo do hotel; o motivo fica
  em `lastError`: `FICHA_INCOMPLETA`, `SEM_CONEXAO` ou `CONEXAO_RECUSADA`) e `CANCELLED`
  ("Não enviar", retenção ou registro cancelado).
- Chave de idempotência única `(tenantId, idempotencyKey)`:
  `<reservationId>:<operation>:<guestId|->`. Toda gravação é upsert por essa chave.
- **Data e hora dos eventos.** A migração acrescenta `reservation.checked_in_at?` e
  `checked_out_at?`, gravadas por `checkIn` e `checkOut` em `lifecycle.ts`. `buildRegisterBody`
  (`check_in_em`, `check_out_em`) e o `CHECKOUT` (`data_hora`) usam essas colunas, nunca `now`:
  o envio pode sair minutos ou dias depois. Reservas que fizeram check-in antes da migração (sem a
  coluna) usam a data de entrada no horário de check-in do hotel 🟡.
- **Uma regra só: `reconcileFnrh(tx, tenantId, reservationId, {manual?})`** em
  `src/modules/fnrh/enqueue.ts`. Idempotente, calcula as linhas pelo **estado atual** da reserva
  e é chamada por todos os pontos abaixo. Nunca chama o governo.
  1. Sem `fnrh_connection`: as linhas `PENDING` da reserva viram `BLOCKED`/`SEM_CONEXAO` e nada é
     criado. Com `NEEDS_RECONNECT`: idem, com `CONEXAO_RECUSADA`.
  2. Conexão com `autoSubmit = false`, sem `manual` e sem nenhuma linha da reserva: nada.
  3. Reserva que não está `CHECKED_IN` nem `CHECKED_OUT`: nada.
  4. Sem `REGISTER` `SENT`: garante a linha `REGISTER`. Com `manual`, reativa uma `REGISTER`
     `CANCELLED` ou `FAILED` para `PENDING` com `attempts = 0`. Se a `REGISTER` não está
     `PROCESSING`, o status sai de `fnrhReady`: algum hóspede a enviar sem ficha pronta →
     `BLOCKED`/`FICHA_INCOMPLETA`; todos prontos → `PENDING`. O corpo é montado na hora do envio,
     então a reserva que já fez check-out vai com `CHECKOUT_REALIZADO` e nenhuma linha `CHECKOUT`
     é criada.
  5. Com `REGISTER` `SENT`: `ADD_GUEST` para cada hóspede a enviar sem `fnrhHospedeId` (com o
     mesmo cálculo de `BLOCKED`/`PENDING`); se a reserva está `CHECKED_OUT`, `CHECKOUT` para cada
     hóspede com `fnrhHospedeId` e sem `fnrhCheckedOutAt`. Com `manual`, reativa as `CANCELLED`
     ou `FAILED` dessas chaves.
  6. `REGISTER` `CANCELLED`: as linhas não enviadas da reserva vão junto para `CANCELLED`.
- **Quem chama `reconcileFnrh`** (na mesma transação, depois do `recordAudit`): `checkIn` e
  `checkOut` (`lifecycle.ts`); `writeFicha` (balcão, pré-check-in, importação do gov.br);
  adicionar, remover ou excluir do envio um acompanhante; salvar ou remover dados sensíveis;
  "Enviar ao governo" no cartão (`manual: true`); conectar e reconectar; o job `fnrh.submit`
  depois de marcar uma `REGISTER` como `SENT` (para criar o `CHECKOUT` se a saída aconteceu
  enquanto o registro estava em voo); e `fnrh.domains-refresh`, nas reservas com linhas
  `BLOCKED`/`FICHA_INCOMPLETA`, quando um código volta a ficar ativo. O job também confere, antes
  de cada envio, se `fnrhReady` ainda passa (um código pode ter ficado inativo): se não, a linha
  volta a `BLOCKED`.
- **Quem vai no registro 🟡.** Todos os hóspedes da reserva (`reservationGuests`), menos os
  marcados pela recepção com "Não enviar este hóspede ao governo" (`fnrhExcludedAt`, com motivo,
  `reservations.write`, auditado `fnrh.guest_excluded`). O principal não pode ser excluído. Um
  hóspede sem ficha pronta trava o registro inteiro (o `REGISTER` manda a reserva toda), e a tela
  diz isso com o nome de quem falta: "Parada: falta a ficha de Ana". A recepção completa a ficha
  ou exclui a pessoa. Faltar acompanhante (menos linhas que `adults + children`) **não** trava: o
  cartão mostra "Faltam N acompanhantes na ficha" e as contagens enviadas saem dos hóspedes
  enviados.
- **`fnrhReady(guest, reservation, domains, checkIn)`**, função pura única em `ficha-rules.ts`,
  usada pelo `reconcileFnrh`, pelo job e pelo aviso do check-in. Pronta = `fichaStatus` completo
  com códigos ativos, mais documento aceito pelo governo: CPF ou passaporte; menor de 18 anos sem
  CPF nem passaporte conta como pronto se tiver o documento do responsável 🟡 **a validar**. A
  `fichaStatus` da 5A continua sendo o aviso de "ficha completa" na tela; `fnrhReady` é o que
  manda no envio.
- **Ordem:** o job processa por reserva, em ordem de criação. `ADD_GUEST` e `CHECKOUT` só rodam
  com a `REGISTER` da reserva `SENT`. Ids devolvidos vão para `Reservation.fnrhReservaId` e
  `ReservationGuest.fnrhHospedeId`; registro com `CHECKOUT_REALIZADO` e `CHECKOUT` enviado gravam
  `ReservationGuest.fnrhCheckedOutAt`.
- **Ficha incompleta não bloqueia o check-in 🟡.** O check-in continua só avisando, agora com o
  texto "Ficha incompleta: o envio ao governo fica parado até completar".
- **Corpo do `REGISTER`:** `numero_reserva` = código da reserva do Phzm (único por hotel; dá a
  idempotência natural do governo); `data_entrada` = menor `checkIn` das estadias, `data_saida` =
  maior `checkOut`; `quantidade_hospede_adulto`/`quantidade_hospede_menor` contados dos hóspedes
  enviados pela idade na data de entrada (`isMinorOn`); `origem_reserva_id` = `OTA` para canais
  `BOOKING`/`AIRBNB`, senão `MEIOHOSPEDAGEM`; `numero_reserva_ota` omitido na 5B (a reserva não
  guarda o id externo da OTA). Para cada hóspede, `is_principal`, `situacao_hospede`
  (`CHECKIN_REALIZADO`, ou `CHECKOUT_REALIZADO` com `check_out_em` se a reserva já saiu),
  `check_in_em`, `dados_pessoais` montados da ficha (§5.4.4) e `dados_ficha`
  (`motivo_viagem_id`, `meio_transporte_id` da reserva). Montagem numa função pura
  `buildRegisterBody(reservation, guests, domains)` testada por unidade.
- `CONFLICT` (reserva já existe no governo, retry depois de timeout): o job busca a reserva por
  `numero_reserva` (`findReservation` + `listReservationGuests`) e lê os ids em vez de falhar 🟡
  **a validar** (o manual v1.3 diz que o governo não duplica por `numero_reserva`).
- **Tentativas:** `attempts` e `nextAttemptAt` com espera de 1 min, 5 min, 15 min, 1 h, 6 h,
  24 h; depois `FAILED`. `UNAVAILABLE` e rede: tenta de novo. `BAD_REQUEST`: `FAILED` na hora (é
  dado errado; tentar de novo não resolve) com o código. `UNAUTHORIZED`: a conexão vira
  `NEEDS_RECONNECT`, as linhas `PENDING` do hotel viram `BLOCKED`/`CONEXAO_RECUSADA`, e voltam a
  `PENDING` quando a conexão for refeita (`reconcileFnrh`).
- **Linha presa:** `PROCESSING` com `updated_at` há mais de 10 min (o worker caiu no meio) volta a
  `PENDING`. No `REGISTER` repetido, o tratamento de `CONFLICT` evita duplicar; no `ADD_GUEST`, o
  job lê `listReservationGuests` antes de incluir.
- **Hotel suspenso:** a FNRH é obrigação legal, então o job envia mesmo com a assinatura suspensa,
  e "Reenviar" funciona com `allowWhenSuspended` 🟡.
- Auditoria: `fnrh.submitted` (ator null, worker) `{submissionId, operation, hasSensitive}`,
  `fnrh.failed` `{submissionId, operation, code}`, `fnrh.resubmitted` (ator), `fnrh.cancelled`,
  `fnrh.guest_excluded`.

#### 5.3.4 Telas da FNRH

- **Ficha da reserva**, aside "Hóspedes", cartão "Ficha no governo (FNRH)" (`frontdesk.operate`):
  uma linha por hóspede com o status em palavras ("Enviada", "Na fila", "Parada: ficha
  incompleta", "Parada: falta a ficha de Ana", "Erro: o governo recusou o CPF"), data do último
  envio, botões "Enviar ao governo" (cria ou reativa as linhas, `reconcileFnrh` com `manual`),
  "Reenviar" (para `FAILED`), "Não enviar" (cancelar a linha, `reservations.write`, com motivo) e
  "Não enviar este hóspede ao governo" (por acompanhante, `reservations.write`, com motivo). Sem
  conexão: "Conecte a FNRH em Configurações para enviar sozinho" (link só para quem tem
  `settings.manage`). O motivo do "Não enviar" é pedido (3 a 200 caracteres) e não é gravado: a
  5B tem migração única e o audit não guarda texto livre. O do hóspede excluído fica em
  `reservation_guest.fnrh_excluded_reason`.
- **Hoje** (`calendar-alerts.tsx`, sob `can(role, 'reservations.write')`): bloco "Fichas do
  governo" com contagem de `BLOCKED` e `FAILED` e a lista das reservas (link para a ficha de
  cada uma), aviso quando a conexão está `NEEDS_RECONNECT`, e aviso das pendências que a retenção
  vai cancelar nos próximos 30 dias (§5.6). Sem nada a avisar, não ocupa espaço.
- **Onboarding:** item opcional `fnrh` ("Conectar a ficha do governo"), como `calendars`
  (`optional: true`, sem mudar `requiredTotal: 4`).

#### 5.3.5 Domínios e o job de atualização

Ver §5.4. O job `fnrh.domains-refresh` usa a credencial de qualquer hotel conectado (o primeiro
em ordem de id, com fallback para o próximo em erro), porque os domínios são nacionais.

#### 5.3.6 Importação dos pré-check-ins do gov.br

- `Guest.cpfLookup` (HMAC do CPF normalizado, `lookupHash`), `Guest.passportLookup` (HMAC do
  número do passaporte em maiúsculas sem espaço) e `Guest.phoneLookup` (§5.5.2) passam a ser
  gravados sempre que a ficha grava CPF, passaporte ou telefone. Servem também ao `relatedGuests`
  da LGPD e à conciliação do pré-check-in (§5.2.1).
- **Backfill** num passo próprio e idempotente para **todos** os hotéis, não só os conectados:
  o job `guests.retention` preenche, em lotes, os `*Lookup` nulos de hóspedes não anonimizados
  com `*Enc` ou `phone` presente (abrindo os `*Enc` com a chave).
- Job `fnrh.import-precheckins` a cada 30 min, para hotéis conectados: `listPrecheckins` com
  `exibir_vinculado=false` e janela de hoje a hoje + 7 dias; para cada pré-check-in, casa por
  `cpfLookup`/`passportLookup` com hóspedes de reservas `CONFIRMED` do hotel com check-in na
  janela.
- Casou com um só hóspede: `writeFicha` com um `parse` que converte o payload do governo para
  `FichaData` e **só preenche campos vazios** (nunca sobrescreve o que a recepção ou o
  pré-check-in do Phzm gravaram) 🟡; audita `guest.fnrh_precheckin_imported` `{guestId, fields}`.
  O `hospede_id` do governo **não** é guardado: no check-in esse hóspede vai no `REGISTER` como os
  outros (§4).
- O parse **descarta** `raca_id`, `deficiencia_id` e `tipo_deficiencia_id`: o governo já tem
  esses dados e o hotel não tem consentimento para guardá-los. Teste do parse confirma o descarte.
- Casou com mais de um hóspede: não importa e conta como "ambíguo". Não casou: só conta. Os dois
  aparecem em Configurações → FNRH ("N pré-check-ins sem reserva encontrada", "N com mais de uma
  reserva possível"). Nada é gravado do que não foi importado.

### 5.4 Domínios oficiais

#### 5.4.1 Cache

- Tabela global `fnrh_domain` (sem `tenant_id` e sem RLS; é a primeira tabela global de dados
  de referência do projeto): `domain` (ex.: `pessoas/generos`), `code`, `label`, `active`,
  `fetchedAt`. Único `(domain, code)`. O `ALTER DEFAULT PRIVILEGES` das migrações dá
  `INSERT/UPDATE/DELETE` ao `phzm_app` em toda tabela nova, então a migração faz
  `REVOKE INSERT, UPDATE, DELETE, TRUNCATE ON fnrh_domain FROM phzm_app` (como em `audit_log` e
  `oauth_state`): o app só lê, e o job escreve por `ownerQuery`.
- A migração **semeia** os valores oficiais do manual v2.1 (o PDF está em `docs/superpowers/refs/`).
  Assim tudo funciona sem nenhuma credencial. Códigos (o rótulo em português é do mapa local):

  | Domínio | Códigos |
  | --- | --- |
  | `pessoas/generos` | HOMEM, MULHER, OUTRO, NAOINFORMADO |
  | `fnrh/motivos_viagem` | COMPRAS, CONGRESSO_FEIRA, ESTUDOS_CURSOS, LAZER_FERIAS, NEGOCIOS, PARENTES_AMIGOS, RELIGIAO, SAUDE |
  | `fnrh/meios_transporte` | ONIBUS, AUTOMOVEL, AVIAO, MOTO, NAVIO_BARCO, PE, TREM, BICICLETA |
  | `pessoas/tipos_documento` | CPF, PASSAPORTE |
  | `pessoas/racas` | AMARELA, BRANCA, INDIGENA, PARDA, PRETA, NAOINFORMAR |
  | `pessoas/opcao_deficiencia` | SIM, NAO, NAOINFORMAR |
  | `pessoas/tipos_deficiencia` | FISICA, AUDITIVA_SURDEZ, VISUAL, INTELECTUAL, MULTIPLA |
  | `hospedes/situacoes` | PRECHECKIN_NAOVINCULADO, PRECHECKIN_PENDENTE, PRECHECKIN_REALIZADO, CHECKIN_REALIZADO, CHECKOUT_REALIZADO, NOSHOW, CANCELADO |
  | `reservas/situacoes` | CRIADA, EM_ANDAMENTO, CONCLUIDA, NOSHOW, CANCELADA |

  Origem da reserva (`MEIOHOSPEDAGEM`, `OTA`) fica como constante no código: não há endpoint de
  domínio para ela no swagger.
- Job `fnrh.domains-refresh` diário (`0 5 * * *`): para cada domínio, `upsert` do que veio e
  `active = false` no que sumiu (nunca apaga, porque há fichas gravadas com o código).
- `src/modules/guests/fnrh-domains.ts` mantém a API (`DomainOption`, `codesOf`, `labelOf`,
  `countryOptions`, `UFS`, `COUNTRY_CODES`) e ganha `loadFnrhDomains(tx): Promise<FnrhDomains>`
  no servidor. Os formulários (balcão e pré-check-in) recebem as opções por props, não por
  import estático. Os rótulos em português vêm do nosso mapa local quando existir (o label do
  governo é o fallback). O schema vira `fichaSchemaFor(domains)` (§5.2.1).
- Países: a v2 usa ISO 3166-1 alfa-2 em `PaisNacionalidade_id` e `PaisResidencia_id`, que é o
  que a 5A já grava. A spec geral (§11, "siglas IBGE") estava errada e fica corrigida aqui. UFs e
  municípios IBGE continuam locais.

#### 5.4.2 Mudanças na ficha

- `nationalityType` (BRASILEIRO/ESTRANGEIRO) sai do formulário: a v2 não tem esse campo. A
  coluna fica (migração não destrutiva) e passa a ser derivada (`BR` → brasileiro) só para a regra
  de obrigatoriedade.
- Tipo de documento: a API aceita só `CPF` e `PASSAPORTE`. Brasileiro manda CPF. Estrangeiro
  manda passaporte ou, se tiver, CPF. Os tipos RG, CNH, RNM, DNI e certidão continuam aceitos
  para registro local, mas a ficha mostra "Para o governo, informe CPF ou passaporte" e
  `fnrhReady` (§5.3.3) recusa 🟡 **a validar** (estrangeiro do Mercosul só com DNI). Exceção:
  menor sem CPF nem passaporte passa com o documento do responsável. Quem não tem como ficar
  pronto (o caso do DNI) pode ser excluído do envio pela recepção, para não travar a família.
- Campos novos na ficha: raça e deficiência (via `GuestSensitive`, §5.2.2).

#### 5.4.3 Migração dos códigos gravados

`UPDATE` na migração (colunas de texto, sem mudança de esquema):

| Coluna | Antigo → oficial |
| --- | --- |
| `guest.gender` | FEMININO → MULHER, MASCULINO → HOMEM, NAO_INFORMADO → NAOINFORMADO, NAO_BINARIO → OUTRO 🟡, OUTRO → OUTRO |
| `reservation.travel_reason` | LAZER → LAZER_FERIAS, EVENTO → CONGRESSO_FEIRA, ESTUDOS → ESTUDOS_CURSOS; os outros que já batem ficam |
| `reservation.transport_mode` | só os que já batem ficam |
| `guest.document_type` | PASSAPORTE fica; os demais ficam como estão |

O que não tem equivalente (motivo `OUTRO`, transporte `OUTRO`, documentos fora de CPF e
passaporte) **não é apagado**. A validação trata o código inativo como faltante: o select aparece
vazio com a dica "A opção anterior não existe mais na ficha do governo. Escolha de novo." Antes de
escrever o mapa final, o construtor confere os códigos atuais de `fnrh-domains.ts` contra o
manual.

#### 5.4.4 Ficha → payload do governo

`toFnrhPessoa(guest, sensitive, domains)` (pura): `nome`, `nome_social`, `PaisNacionalidade_id`,
`genero_id`, `data_nascimento`, `raca_id`/`deficiencia_id`/`tipo_deficiencia_id` só se
declarados (sem declaração, os campos são omitidos 🟡 **a validar** se o governo exige
`NAOINFORMAR`), `documento_id {numero_documento sem pontuação, tipo_documento_id}`,
`contato {email, telefone, cep, logradouro, numero, complemento, bairro, PaisResidencia_id,
cidade_id, estado_id}` (cidade e UF obrigatórias quando reside no Brasil). Menor: documento do
responsável a partir de `guardianGuestId` ou `guardianDocument`.

**Campos obrigatórios 🟡 a validar.** Os `required` do swagger estão errados: usam nomes que não
existem nas propriedades (`CodigoMH`, `TotalAdulto` e `TotalMenor` em `A_ReservaCreate_DTO`;
`Numero` e `TipoDocumento_id` em `A_Documento_DTO`; `MotivoViagem_id` em `A_Ficha_DTO`), e
`DadosHospede`/`A_PessoaBase_DTO` não têm `required`. A coluna "Obrigatório" do PDF não sai na
extração de texto. Lista adotada, a conferir visualmente no PDF e em homologação:

| Objeto | Obrigatórios |
| --- | --- |
| `reserva` | `numero_reserva`, `data_entrada`, `data_saida`, `quantidade_hospede_adulto`, `quantidade_hospede_menor`, `origem_reserva_id` |
| hóspede | `is_principal`, `situacao_hospede`, `check_in_em`; `check_out_em` com `CHECKOUT_REALIZADO` |
| `dados_pessoais` | `nome`, `PaisNacionalidade_id`, `genero_id`, `data_nascimento`, `documento_id` (ou documento do responsável, se menor); `tipo_deficiencia_id` se `deficiencia_id = SIM` |
| `documento_id` | `numero_documento`, `tipo_documento_id` |
| `contato` | `telefone` ou `email`, `PaisResidencia_id`; `cidade_id` e `estado_id` se `PaisResidencia_id = BR` |
| `dados_ficha` | `motivo_viagem_id`, `meio_transporte_id` |

É a mesma lista que a 5A já exige para a ficha completa, mais o documento aceito pelo governo.

### 5.5 WhatsApp e e-mail

#### 5.5.1 Número e credenciais

- Número único do Phzm (D4), credenciais em env (§7): o modelo `getPlatformMp()` (env lida a cada
  chamada para os testes ligarem e desligarem). Cada `MessageLog` grava `senderId` (o
  `phone_number_id` usado), para o número por hotel caber depois sem migração de dados.
- `src/modules/whatsapp/api/{client,http-client,fake-client,get-client}.ts`:
  `interface WhatsAppClient { sendTemplate(input: {to, template, language: 'pt_BR', components}):
  Promise<{messageId}>; sendText(input: {to, body}): Promise<{messageId}> }`. `WaError` com
  `code: 'UNAUTHORIZED' | 'RATE_LIMITED' | 'BAD_REQUEST' | 'TEMPLATE' | 'RECIPIENT' |
  'UNAVAILABLE'` e o código numérico da Meta (`metaCode`), nunca o texto. Mapa: 0/190/3/10/131005
  → UNAUTHORIZED; 4/80007/130429/131056 → RATE_LIMITED; 132000/132001/132012/132015/132016 →
  TEMPLATE; 131026/131047/131050/131051 → RECIPIENT; 5xx e rede → UNAVAILABLE; resto →
  BAD_REQUEST. `FakeWhatsApp` com `sent[]`, ids `wamid.FAKE-<n>`, `failNext`, `deliver(id)`,
  `read(id)`. `whatsappConfigured()` = as quatro envs presentes ou fake ativo
  (`WHATSAPP_FAKE=1`).
- URL `https://graph.facebook.com/<WHATSAPP_GRAPH_VERSION>/<WHATSAPP_PHONE_NUMBER_ID>/messages`,
  `Authorization: Bearer`, timeout de 10 s.

#### 5.5.2 Consentimento (opt-in)

- `Guest` ganha `whatsappOptInAt?`, `whatsappOptInVersion?`, `whatsappOptInSource?`
  (`CHECKOUT` | `DESK` | `PRECHECKIN`) e `whatsappOptOutAt?`. Versão em
  `WHATSAPP_CONSENT_VERSION` (`src/modules/messages/consent.ts`).
- **Reserva no site:** checkbox opcional, desmarcado 🟡, abaixo do aceite da política: "Quero
  receber avisos desta reserva pelo WhatsApp." O schema `publicInput`
  (`src/modules/booking/public-booking.ts`) ganha `whatsappOptIn: z.boolean()`.
- **Balcão:** na criação da reserva e na ficha, "O hóspede autorizou avisos pelo WhatsApp"
  (`frontdesk.operate`), auditado `guest.whatsapp_opt_in` `{source: 'DESK'}`.
- **Pré-check-in:** o mesmo checkbox opcional.
- **Telefone normalizado.** `normalizeWaId(phone)` (`src/modules/whatsapp/phone.ts`, pura) leva
  o E.164 do `Guest.phone` e o `from`/`wa_id` da Meta à mesma forma: só dígitos, e celular
  brasileiro de 12 dígitos (`55` + DDD + 8 dígitos começando em 6 a 9) ganha o nono dígito. A
  Meta costuma mandar o `wa_id` brasileiro sem o 9 🟡 **a validar** no checklist da Meta. Teste
  unitário com os dois formatos. `toLookup`, `Guest.phoneLookup` e a supressão usam
  `lookupHash(normalizeWaId(...))`.
- `Guest.phoneLookup` (coluna nova, índice por tenant) é gravado sempre que `phone` muda
  (`writeFicha`, criação de reserva) e preenchido no backfill (§5.3.6).
- **Saída pela ficha:** "Parar mensagens pelo WhatsApp" grava `whatsappOptOutAt` daquele hóspede.
- **Saída pelo próprio WhatsApp:** para o hóspede, o número do Phzm é um remetente só, então o
  "PARAR", "SAIR" ou "STOP" (sem acento, maiúsculas ignoradas) vale para **todos os hotéis**
  (LGPD art. 8º §5º e política da Meta). Tabela global `whatsapp_suppression(to_lookup PK,
  created_at)`, sem tenant, escrita só por funções SECURITY DEFINER (`EXECUTE` só para
  `phzm_app`): `whatsapp_suppress(p_to_lookup)` grava a supressão e cancela as linhas `QUEUED` de
  WhatsApp de todos os hotéis com aquele `to_lookup`; `whatsapp_unsuppress(p_to_lookup)` apaga;
  `whatsapp_is_suppressed(p_to_lookup) RETURNS boolean`. A resposta é "Pronto, você não vai mais
  receber avisos por este número. Para voltar, responda VOLTAR."
- **Voltar:** responder "VOLTAR" apaga a supressão e confirma. Um opt-in novo num hotel não
  derruba a supressão sozinho; o cartão "Mensagens" mostra "Este número pediu para não receber
  avisos. Para voltar, o hóspede responde VOLTAR."
- Envia só se: WhatsApp configurado, `Guest.phone` presente, opt-in gravado e sem opt-out
  posterior, número fora da supressão, hóspede não anonimizado, hotel não suspenso 🟡 (o
  WhatsApp custa por mensagem). `enqueueGuestMessage` e `messages.send` conferem tudo isso.
- Reservas antigas não têm opt-in e não recebem WhatsApp. O e-mail vale para elas.
- **Textos de privacidade.** Uma tarefa do plano atualiza `/privacidade`
  (`src/app/(public)/privacidade/page.tsx`): a seção 6 (operadores, hoje só Mercado Pago e
  Railway) ganha Meta/WhatsApp, Resend, Oracle Cloud (servidor do piloto) e Cloudflare R2 quando
  ligado; uma linha sobre transferência internacional com a base do art. 33; o envio ao governo
  (FNRH, SERPRO/MTur) como cumprimento de obrigação legal (art. 7º, II), com dados sensíveis só
  sob consentimento; o CPF do responsável do hotel enviado como solicitante. A versão do texto e o
  `CONSENT_VERSION` do checkout sobem. A landing (`src/app/(public)/page.tsx`) troca "chega em
  breve" por um texto que dependa do que estiver ligado (o construtor ajusta a frase quando a
  Meta aprovar).

#### 5.5.3 Templates

Todos em `pt_BR`, categoria **utility**, sem texto promocional (para a Meta não reclassificar
como marketing). Variáveis nomeadas. Botão de URL dinâmica onde indicado. Texto proposto (o
construtor pode ajustar a redação ao submeter; os nomes e as variáveis valem como contrato):

| Template | Quando | Corpo (resumo) | Variáveis | Botão |
| --- | --- | --- | --- | --- |
| `reserva_confirmada` | Reserva passa a `CONFIRMED`, hotel com `whatsappContact` | "Olá, {{nome}}! Sua reserva {{codigo}} em {{hotel}} está confirmada: entrada {{entrada}}, saída {{saida}}." | nome (primeiro nome), codigo, hotel, entrada, saida | "Falar com a pousada" → `https://wa.me/{{1}}` |
| `reserva_confirmada_sem_contato` | Idem, hotel sem `whatsappContact` | Mesmo corpo | Mesmas | Nenhum |
| `lembrete_checkin` | D−N, ficha completa, hotel com `whatsappContact` | "Olá, {{nome}}! Sua chegada em {{hotel}} é {{entrada}}, a partir das {{hora}}. {{instrucoes}}" | nome, hotel, entrada, hora, instrucoes | "Falar com a pousada" → `https://wa.me/{{1}}` |
| `lembrete_checkin_sem_contato` | Idem, hotel sem `whatsappContact` | Mesmo corpo | Mesmas | Nenhum |
| `pre_checkin` | D−N com ficha incompleta, ou pela recepção | "Olá, {{nome}}! Para agilizar sua chegada em {{hotel}} ({{entrada}}), preencha a ficha de hóspede." | nome, hotel, entrada | "Preencher ficha" → `<APP_URL>/pre-checkin/{{1}}` |
| `link_pagamento` | Pela recepção | "Olá, {{nome}}! Você pode pagar o sinal da reserva {{codigo}} em {{hotel}} pelo link." | nome, codigo, hotel | "Pagar" → `<APP_URL>/reservar/{{1}}` |
| `pos_estadia_avaliacao` | Dia seguinte ao check-out, só se ligado | "Obrigado pela estadia em {{hotel}}, {{nome}}! Se puder, conte como foi." | nome, hotel | "Avaliar" → `<APP_URL>/avaliar/{{1}}` |

- Botão de URL dinâmica na Meta é uma base fixa, aprovada com o template, mais um sufixo
  variável: a base vale por ambiente (o `APP_URL` de produção vai na aprovação). Por isso o botão
  exige o parâmetro, e a variante `_sem_contato` (sem botão) é escolhida no enqueue quando o hotel
  não tem `whatsappContact` 🟡. O sufixo do `wa.me` é o número do hotel só em dígitos.
- `<APP_URL>/avaliar/<tenantSlug>` é uma rota pública nova que redireciona (302) para
  `TenantSettings.reviewUrl`, ou 404 se a avaliação estiver desligada. O link de avaliação pode
  estar em qualquer domínio (Google, TripAdvisor) e não caberia como sufixo de uma base fixa.

- `instrucoes` vem de `TenantSettings.arrivalInstructions` (até 300 caracteres, sem quebra de
  linha, que a Meta recusa em variável); vazio vira "Até breve!".
- Mensagens de sessão (sem template, só dentro da janela de 24 h aberta pelo hóspede):
  `resposta_automatica`, `opt_out_confirmacao` e `opt_in_confirmacao` (o "VOLTAR"). Enviadas
  inline pelo webhook com `sendText` (§5.5.6), não pelo outbox.
- `pos_estadia_avaliacao` desligado por padrão (D11). Só liga com `reviewUrl` preenchido.
- Registro dos nomes e da linguagem num único arquivo `src/modules/messages/templates.ts`
  (`TEMPLATES`, com `buildComponents(params)` e o equivalente de e-mail). Os três textos de
  sessão ficam no mesmo arquivo, marcados como `kind: 'session'`.

#### 5.5.4 E-mail em paralelo 🟡

- Mesmo outbox, `channel = EMAIL`, enviado com `getEmailSender()` (Resend). E-mails de
  `reserva_confirmada`, `lembrete_checkin`/`pre_checkin` e `link_pagamento`, quando o hóspede tem
  e-mail. Base legal: execução do contrato (aviso da própria reserva), então não exige o opt-in
  do WhatsApp. Sem `RESEND_API_KEY` fora de produção, cai no `consoleSender` (já existente).
- HTML simples com a marca do hotel (nome e cor), texto puro junto, link "Falar com a pousada"
  quando houver `whatsappContact`. Funções `build<Template>Email(params)` ao lado de
  `buildInvitationEmail`.
- Assunto e remetente: `EMAIL_FROM` (Phzm) com o nome do hotel no assunto.
- `EmailMessage` ganha `idempotencyKey?`, e `createResendSender` a manda como header
  `Idempotency-Key` (o id da linha do `message_log`). Assim a volta de `SENDING` para `QUEUED`
  (§5.5.7) não repete o e-mail; o risco de duplicata fica só no WhatsApp. Conferir no Context7 o
  header e a janela de idempotência do Resend antes de codar.

#### 5.5.5 Outbox: `MessageLog`

- Tabela `message_log` (campos em §6). Uma linha por mensagem por canal.
- Status (`MessageStatus`): `QUEUED` → `SENDING` → `SENT` → `DELIVERED` → `READ`, ou `FAILED`,
  ou `CANCELLED` (opt-out, anonimização, reserva cancelada, mensagem velha). E-mail para em `SENT`.
- `paramsEnc`: as variáveis do template, calculadas no momento de enfileirar e cifradas com
  `sealBound(..., 'messages', tenantId:messageId)`. Calcular na hora é necessário porque o link
  do pré-check-in só existe em claro na emissão (o banco guarda só o hash do token).
- `toLookup` (`lookupHash(normalizeWaId(phone))`, §5.5.2) e `toLast4` para exibir; o telefone em
  claro é relido de `Guest.phone` na hora do envio (se mudou, vale o novo; se sumiu,
  `CANCELLED`). E-mail idem. Toda linha do outbox tem `guestId`; as mensagens de sessão, que não
  têm `Guest` certo, não passam pelo outbox (§5.5.6).
- Chave de idempotência única `(tenantId, idempotencyKey)`, sem token nem dado pessoal em claro:
  `reserva_confirmada:<reservationId>:WHATSAPP`, `lembrete:<reservationId>:<checkIn>:<canal>`
  (a mesma para `lembrete_checkin` e `pre_checkin` automáticos, então o job pode rodar de novo
  sem duplicar), `pre_checkin:<preCheckinId>:<tokenHashPrefix>:<canal>` (envio manual),
  `link_pagamento:<reservationId>:<sha256(token) prefixo de 16>:<canal>`. Repetir o evento não
  duplica.
- `staleAt`: depois disso a linha vira `CANCELLED` sem enviar (lembrete e pré-check-in: data de
  entrada; confirmação: 48 h; link de pagamento: validade do link).
- `enqueueGuestMessage(tx, tenantId, {template, reservationId, guestId, params, channels})` em
  `src/modules/messages/enqueue.ts` decide os canais elegíveis e grava as linhas. Nunca chama a
  Meta.
- **Gatilhos:**
  - `reserva_confirmada`: em toda passagem para `CONFIRMED` (`applyDepositApproved`, que cobre
    Pix manual, balcão e Pix MP; e `createReservationCore` quando a reserva já nasce confirmada).
  - `lembrete_checkin`/`pre_checkin`: job diário (§5.5.7).
  - `pre_checkin` e `link_pagamento` manuais: `PrecheckinCard` e `PaymentLinkCard` ganham
    "Enviar ao hóspede" (WhatsApp e/ou e-mail, conforme elegível), `frontdesk.operate`. O
    `issuePrecheckinLink` existente passa a aceitar `{send: true}` e enfileira na mesma transação
    (o link novo invalida o anterior, como hoje). Os botões `wa.me` continuam como alternativa
    quando o envio oficial não está disponível ou o hóspede não autorizou.
  - Reserva cancelada: as linhas `QUEUED` dela viram `CANCELLED`.
- Auditoria: `message.queued` `{messageId, template, channel}` só nos envios manuais (os
  automáticos ficam no próprio `message_log`); `message.failed` `{messageId, code}` pelo worker.

#### 5.5.6 Webhook da Meta

- Rota `src/app/api/webhooks/whatsapp/route.ts`, `dynamic = 'force-dynamic'`, `no-store`.
- `GET`: confere `hub.mode = subscribe` e `hub.verify_token` contra `WHATSAPP_VERIFY_TOKEN`
  (`timingSafeEqual`), responde 200 com `hub.challenge` em texto puro; senão 403.
- `POST`: `readLimited` até 4 MB (a Meta manda até 3 MB); verifica
  `X-Hub-Signature-256: sha256=<hex>` = HMAC-SHA256 do **corpo cru** com `WHATSAPP_APP_SECRET`,
  em `src/modules/whatsapp/signature.ts` (`verifyMetaSignature`, pura, nunca lança, tempo
  constante); inválida → 401 sem tocar no banco. Depois da assinatura, sempre 200.
- O corpo é validado por Zod (só os campos usados). Processamento inline com orçamento de 3 s 🟡:
  - **Status** (`statuses[]`): o tenant é achado por
    `public.message_log_lookup(p_provider_message_id text) RETURNS (tenant_id uuid, id uuid)`
    (SECURITY DEFINER, `EXECUTE` só para `phzm_app`, no molde de `subscription_payment_lookup`).
    Depois, em `withTenant`, atualiza **só para frente** (`SENT < DELIVERED < READ`; `FAILED` é
    final e não é sobrescrito por um `SENT` atrasado; `FAILED` chegando depois de `DELIVERED` é
    ignorado), grava `deliveredAt`/`readAt`/`failedAt`, `pricingCategory` e o `metaCode` do erro.
    A regra monotônica já torna o webhook idempotente: não é preciso `webhook_event`.
  - **Mensagens recebidas** (`messages[]`): nunca grava o conteúdo. Calcula
    `lookupHash(normalizeWaId(from))`; acha o hotel por `public.whatsapp_inbound_lookup(p_to_lookup
    text) RETURNS (tenant_id uuid, guest_id uuid)` (a mensagem mais recente enviada àquele número,
    SECURITY DEFINER). As respostas são **mensagens de sessão enviadas inline** com `sendText`
    para o próprio `from` (a janela de 24 h acabou de abrir e o número está em claro no corpo
    recebido), fora de transação e dentro do orçamento. Nada passa pelo outbox, porque o
    remetente pode não ser hóspede ou ser vários `Guest`.
    - "PARAR"/"SAIR"/"STOP": `whatsapp_suppress` (§5.5.2), mesmo sem hotel encontrado, e envia
      `opt_out_confirmacao`. "VOLTAR": `whatsapp_unsuppress` e `opt_in_confirmacao`.
    - Outro texto: `resposta_automatica`, no máximo uma por número por dia
      (`consumeRateLimit('wa:autoreply:<lookup>', 1, 86400)`): "Este número só envia avisos de
      {hotel}. Para falar com a pousada: https://wa.me/<whatsappContact>". Hotel sem
      `whatsappContact`: "Este número só envia avisos automáticos de {hotel}." Sem hotel
      encontrado: nenhuma resposta automática.
    - Com hotel encontrado, grava uma linha de `message_log` já com o status final (`SENT` ou
      `FAILED`), `guestId` do lookup, `template` com o nome da mensagem de sessão e chave
      `<template>:<toLookup>:<messageId da Meta recebido>`. Sem hotel, nada é gravado 🟡 (o
      `message_log` exige tenant).
  - Estourou o orçamento: responde 200 assim mesmo; status perdidos são aceitáveis (a Meta
    reenvia só em não-200, então o construtor processa os status antes das respostas
    automáticas, que são menos importantes).

#### 5.5.7 Jobs de mensagens

- `messages.send` a cada minuto: descobre hotéis com linhas `QUEUED` e `nextAttemptAt <= now`
  (`ownerQuery`), lotes de 50 por hotel, marca `SENDING` numa transação, envia fora dela, grava o
  resultado. Espera entre tentativas: 1 min, 5 min, 15 min, 1 h, 6 h; depois `FAILED`.
  `RATE_LIMITED`/`UNAVAILABLE` → tenta de novo; `RECIPIENT`/`BAD_REQUEST` → `FAILED`;
  `TEMPLATE` → `FAILED` e alerta no Sentry só com o código; `UNAUTHORIZED` → para o lote de todos
  os hotéis e alerta no Sentry (o token da plataforma venceu). Linhas `SENDING` há mais de 10 min
  (worker caiu no meio) voltam a `QUEUED` 🟡 (no WhatsApp o risco de duplicata é pequeno e
  aceito, porque a Meta não tem chave de idempotência; no e-mail o `Idempotency-Key` evita).
- `messages.reminders` de hora em hora (`5 * * * *`): para cada hotel, **a partir das 10h locais**
  🟡 (hora ≥ 10, para não perder o dia se o worker estiver fora às 10h), enfileira para reservas
  `CONFIRMED` com entrada em hoje + `reminderDaysBefore`, com a chave
  `lembrete:<reservationId>:<checkIn>:<canal>` (um envio por reserva e data, mesmo rodando várias
  vezes):
  - Ficha do principal completa, ou pré-check-in já enviado: `lembrete_checkin`.
  - Ficha incompleta e já existe link de pré-check-in vigente emitido há menos de 72 h (coluna
    nova `pre_checkin.issued_at`, gravada a cada emissão):
    `lembrete_checkin`, sem girar o token (a recepção pode ter mandado esse link à mão e girar o
    invalidaria) 🟡.
  - Ficha incompleta sem link vigente recente: `pre_checkin`, emitindo o link pelo núcleo sem
    sessão `issuePrecheckinToken(tx, tenantId, reservationId, now)`, **extraído** de
    `issuePrecheckinLink` (hoje ele não existe separado). Emitir gira o token, como hoje.
  - Também `pos_estadia_avaliacao` para saídas de ontem, se ligado.
- Hotel suspenso: `messages.reminders` pula o hotel; `messages.send` cancela as linhas
  WhatsApp dele (e-mail segue) 🟡.

#### 5.5.8 Telas de mensagens

- **Ficha da reserva**, cartão "Mensagens" no aside (`frontdesk.operate`): lista com o nome do
  aviso em palavras ("Confirmação", "Lembrete de chegada", "Link da ficha", "Link de pagamento"),
  canal (ícone WhatsApp ou e-mail), status em palavras ("Na fila", "Enviada", "Entregue", "Lida",
  "Não entregue: o número não tem WhatsApp") e horário. Mostra a situação do opt-in ("Autorizou
  WhatsApp em 12/01" ou "Não autorizou WhatsApp").
- **Hoje:** bloco "Mensagens não entregues" com as `FAILED` dos últimos 7 dias.
- **Configurações → Mensagens** (`/<hotel>/configuracoes/mensagens`, `settings.manage`): estado
  do WhatsApp do Phzm ("Ativo" ou "Em preparação: por enquanto, os avisos vão por e-mail"),
  lembrete ligado (padrão sim) e dias antes (padrão 2, de 1 a 7), instruções de chegada, avaliação
  pós-estadia (padrão não) com o link de avaliação, e uma prévia do texto de cada aviso.
- `/admin/integracoes` saiu da 5B (§2, não objetivos).

### 5.6 LGPD e retenção

- **Exportar** (`buildExport`) passa a incluir: acompanhantes da reserva marcados; dados
  sensíveis decifrados com a data e a versão do consentimento (auditado também como
  `guest.sensitive_viewed`); documentos só como metadados (tipo, formato, tamanho, sha256,
  enviado em, apagado em), sem o arquivo; mensagens (aviso, canal, status, datas, `toLast4`);
  envios à FNRH (operação, status, enviado em, `fnrhHospedeId`); opt-in e opt-out do WhatsApp.
- **Anonimizar** (`anonymizeGuests`) passa a: apagar a linha de `GuestSensitive`; marcar todos os
  documentos do hóspede com `deletedAt` (`ANONYMIZED`) para o expurgo, **e também** os documentos
  com `reservation_id` das reservas afetadas e `guest_id IS NULL` (soltos do pré-check-in, antes
  de o `pre_checkin` ser apagado; a FK é `SET NULL`); limpar `cpfLookup`, `passportLookup`,
  `phoneLookup` e o opt-in; nas mensagens do hóspede, limpar `paramsEnc`, `toLookup` e
  `toLast4` e cancelar as da fila; remover os acompanhantes marcados do mesmo jeito que o
  principal. Os `fnrh_submission` `SENT` e os `fnrhHospedeId` ficam (guarda legal; não contêm dado
  pessoal). Recusa com "Espere o envio ao governo terminar ou marque 'Não enviar'" se houver
  `fnrh_submission` `PENDING`, `PROCESSING`, `BLOCKED` ou `FAILED` dos hóspedes marcados 🟡.
- **Anonimização automática 🟡:** `TenantSettings.autoAnonymizeYears` (null = desligado, padrão;
  de 1 a 20). O job `guests.retention` (diário, `30 4 * * *`) anonimiza hóspedes cujas reservas
  terminaram todas há mais que o prazo, pelo núcleo sem sessão
  `anonymizeGuestsCore(tx, tenantId, guestIds, {actorUserId: null, reason: 'RETENTION'})`,
  extraído de `anonymizeGuests`. Auditado `guest.anonymized` com `reason: 'RETENTION'`. Antes de
  anonimizar, as submissões FNRH `FAILED` ou `BLOCKED` dessas reservas viram `CANCELLED`
  (`lastError = 'RETENCAO'`, auditado `fnrh.cancelled` com ator null), para uma ficha esquecida
  não segurar o dado além do prazo. `PENDING` e `PROCESSING` adiam para o dia seguinte. A tela
  Hoje avisa desses casos nos 30 dias antes do prazo (§5.3.4).
- Configurações: seção "Privacidade" no formulário de configurações com os dois prazos
  (`settings.manage`, que tem os mesmos papéis de `guests.export_delete`).
- `documents.purge` a cada 15 min: marca `ORPHAN` os documentos soltos que viraram órfãos
  (§5.1.2), apaga do storage os objetos com `deletedAt` e sem `purgedAt`, e no `DiskStorage` apaga
  arquivos sem linha com mtime de mais de 1 h (`listKeys`). Também limpa `paramsEnc` de mensagens
  em estado final há mais de 30 dias.

### 5.7 Correção do E2E intermitente (`tests/e2e/ical.spec.ts:189`)

- Causa principal (alta confiança): a segunda chamada de `syncNow` espera o texto
  "Sincronizado agora há pouco.", que já está na tela desde a primeira sincronização. O teste
  segue para `page.goto('/'+SLUG)` antes de a transação que grava o `sync_conflict` terminar, e a
  tela Hoje é renderizada uma vez só, sem o conflito.
- Correção: `syncNow(expectedToast)` espera o toast com o texto exato da action desta chamada
  ("Calendário sincronizado." ou "Sincronizado, com 1 conflito: veja o aviso em Hoje."), e o teste
  confere o conflito no banco com `expect.poll` sobre `sync_conflict` antes de navegar. Sem
  mudança no código de produção.
- Regra para os E2E da 5B: esperar um sinal produzido pela própria ação (toast, resposta), nunca
  um texto de estado que pode já estar na tela.

## 6. Dados e permissões

### 6.1 Migração única `2026122x_fase5b_documentos_mensagens_fnrh`

**Tabelas novas** (todas com `tenant_id`, FK composta `(tenant_id, x_id)`, RLS ENABLE + FORCE e
policy `tenant_isolation`, FK de `tenant_id` com ON DELETE RESTRICT, exceto as globais
`fnrh_domain` e `whatsapp_suppression`):

- `reservation_guest`: `id`, `tenant_id`, `reservation_id`, `guest_id`, `is_primary`,
  `guardian_guest_id?`, `position`, `fnrh_hospede_id?`, `fnrh_excluded_at?`,
  `fnrh_excluded_reason?`, `fnrh_checked_out_at?`, `created_at`. Únicos
  `(tenant_id, reservation_id, guest_id)` e parcial `(tenant_id, reservation_id) WHERE is_primary`.
  Backfill do principal.
- `guest_document`: `id`, `tenant_id`, `guest_id?`, `reservation_id`, `pre_checkin_id?` (FK
  `ON DELETE SET NULL`), `slot?`, `upload_token_prefix?`,
  `kind` (enum `GuestDocumentKind`), `storage_key?`, `mime`, `size_bytes`, `sha256?`,
  `consent_version`, `uploaded_by_user_id?`, `created_at`, `deleted_at?`, `delete_reason?` (enum
  `DocumentDeleteReason`), `purged_at?`. Índices `(tenant_id, guest_id)`, `(deleted_at, purged_at)`.
- `guest_sensitive`: `guest_id` (PK com `tenant_id`), `tenant_id`, `race_enc?`,
  `disability_enc?`, `disability_type_enc?`, `consent_version`, `consent_at`, `source`,
  `consented_by` (enum `SensitiveConsentBy`), `guardian_guest_id?`, `updated_at`.
- `fnrh_connection`: `tenant_id` (PK), `user_enc`, `key_enc`, `requester_cpf_enc`,
  `requester_cpf_last4`, `status` (enum `FnrhConnectionStatus`: `CONNECTED`, `NEEDS_RECONNECT`),
  `auto_submit` (default true),
  `last_error?`, `last_checked_at?`, `connected_by_user_id`, `connected_at`, `updated_at`.
- `fnrh_submission`: `id`, `tenant_id`, `reservation_id`, `guest_id?`, `operation` (enum
  `FnrhOperation`: `REGISTER`, `ADD_GUEST`, `CHECKOUT`), `status` (enum `FnrhSubmissionStatus`),
  `idempotency_key`, `attempts`
  (default 0), `next_attempt_at`, `last_error?`, `fnrh_id?`, `sent_at?`, `created_at`,
  `updated_at`. Único `(tenant_id, idempotency_key)`; índice `(status, next_attempt_at)`.
- `message_log`: `id`, `tenant_id`, `reservation_id?`, `guest_id?`, `channel` (enum
  `MessageChannel`: `WHATSAPP`, `EMAIL`), `template`, `status` (enum `MessageStatus`),
  `idempotency_key`, `params_enc?`, `to_lookup?`, `to_last4?`, `sender_id?`,
  `provider_message_id?` (único global), `attempts`, `next_attempt_at`, `stale_at?`,
  `last_error?`, `meta_code?`, `pricing_category?`, `queued_by_user_id?`, `created_at`,
  `sent_at?`, `delivered_at?`, `read_at?`, `failed_at?`. Único `(tenant_id, idempotency_key)`;
  índices `(status, next_attempt_at)`, `(tenant_id, reservation_id)`, `(to_lookup, created_at)`.
- `fnrh_domain` (global, sem RLS): `domain`, `code`, `label`, `active`, `fetched_at`; PK
  `(domain, code)`; `REVOKE INSERT, UPDATE, DELETE, TRUNCATE ... FROM phzm_app` (só `SELECT`),
  escrita pelo owner. Semeada (§5.4.1).
- `whatsapp_suppression` (global, sem RLS): `to_lookup` (PK), `created_at`. Nenhum privilégio
  direto para `phzm_app`; acesso só pelas funções da §5.5.2.

**Colunas novas (todas opcionais ou com default):**

- `guest`: `cpf_lookup?`, `passport_lookup?`, `phone_lookup?` (índices por tenant),
  `whatsapp_opt_in_at?`, `whatsapp_opt_in_version?`, `whatsapp_opt_in_source?`,
  `whatsapp_opt_out_at?`.
- `reservation`: `fnrh_reserva_id?`, `checked_in_at?`, `checked_out_at?`.
- `pre_checkin`: `documents_consent_version?`, `sensitive_consent_version?`,
  `whatsapp_opt_in?` (boolean, informativo), `issued_at` (default `now()`, backfill com
  `created_at`).
- `tenant`: `cnpj?`, `cadastur?`.
- `tenant_settings`: `reminder_enabled` (default true), `reminder_days_before` (default 2),
  `arrival_instructions?`, `review_enabled` (default false), `review_url?`,
  `precheckin_documents` (enum `PrecheckinDocumentsMode`: `OFF`, `OPTIONAL`, `REQUIRED`;
  default `OPTIONAL`) 🟡, `document_retention_days` (default 90), `auto_anonymize_years?`.

**Funções SECURITY DEFINER** (`EXECUTE` só para `phzm_app`, `search_path` fixo):
`message_log_lookup(text)`, `whatsapp_inbound_lookup(text)` (devolve `tenant_id` e
`guest_id`), `whatsapp_suppress(text)`, `whatsapp_unsuppress(text)`,
`whatsapp_is_suppressed(text)`.

**Dados:** `UPDATE` dos códigos de domínio (§5.4.3) e backfill de `reservation_guest`.

### 6.2 Telas, resumo

| Onde | O quê | Permissão |
| --- | --- | --- |
| Ficha da reserva, aside "Hóspedes" | Lista de hóspedes (principal e acompanhantes), ficha de cada um, documentos, dados opcionais | `frontdesk.operate`; documentos e sensíveis `guests.view_documents` |
| Ficha da reserva | Cartão "Ficha no governo (FNRH)" | `frontdesk.operate`; "Não enviar" `reservations.write` |
| Ficha da reserva | Cartão "Mensagens"; "Enviar ao hóspede" em `PrecheckinCard` e `PaymentLinkCard` | `frontdesk.operate` |
| Hoje | Blocos "Fichas do governo" e "Mensagens não entregues" | `reservations.write` (como os alertas atuais) |
| Pré-check-in público | Acompanhantes, fotos do documento, dados opcionais, opt-in do WhatsApp | token |
| Reserva no site | Opt-in do WhatsApp | público |
| Configurações → FNRH | Conexão, teste, envio automático, CNPJ e Cadastur | `settings.manage` |
| Configurações → Mensagens | Lembretes, instruções, avaliação | `settings.manage` |
| Configurações (principal) | Seção "Privacidade" (prazos) e "Documentos no pré-check-in" | `settings.manage` |

### 6.3 Actions novas (todas em `actions-auth.test.ts`)

`actions-auth.test.ts` descobre os `actions.ts` no disco e chama cada export sem sessão e com um
papel sem permissão.

- Em `reservas/[code]/actions.ts`: `deleteDocumentAction`, `revealSensitiveAction`,
  `saveSensitiveAction`, `deleteSensitiveAction`, `addCompanionAction`, `removeCompanionAction`,
  `setWhatsappOptInAction`, `sendPrecheckinMessageAction`, `sendPaymentLinkMessageAction`,
  `submitFnrhAction`, `resubmitFnrhAction`, `cancelFnrhSubmissionAction`,
  `excludeFnrhGuestAction`. As que a Recepção pode usar entram em `FRONT_DESK_ALLOWED` (recusa
  testada com a Limpeza): todas menos `cancelFnrhSubmissionAction` e `excludeFnrhGuestAction`
  (`reservations.write`, recusa testada com a Recepção). Se as mensagens de recusa ficarem
  diferentes demais dentro do módulo, o construtor separa em `reservas/[code]/fnrh/actions.ts`.
- Módulos novos em `MODULES`: `configuracoes/fnrh` (`connectFnrhAction`, `testFnrhAction`,
  `disconnectFnrhAction`) e `configuracoes/mensagens` (`updateMessageSettingsAction`), ambos com
  `role: 'front_desk'`, `permission: 'settings.manage'` e `denied: NO_SETTINGS`.
  `updatePrivacySettingsAction` fica no módulo `configuracoes` que já existe.
- **Route handlers não entram no `actions-auth`.** Upload e visualização de documento do painel
  têm teste próprio de integração, no molde do teste de `dados/route.ts`: sem sessão → 401 ou
  redirect, Limpeza → 403, outro hotel → 404, `Origin` de fora → 403. As rotas públicas (upload do
  pré-check-in, webhook, `/avaliar`) também têm testes próprios de recusa.

### 6.4 Permissões (sem ação nova)

- `guests.view_documents` (dono, gerente, recepção): ver e apagar documentos; ver dados
  sensíveis. É o primeiro uso dessa permissão.
- `frontdesk.operate`: enviar documento, editar ficha e acompanhantes, editar sensíveis (junto com
  `guests.view_documents`), opt-in, enviar mensagens, reenviar FNRH.
- `reservations.write`: "Não enviar" à FNRH e "Não enviar este hóspede"; ver alertas em Hoje.
- `settings.manage` (dono, gerente) 🟡: conectar a FNRH, mensagens, privacidade. Gerente pode
  conectar porque muitas pousadas são operadas por ele; a chave é do hotel, não de uma pessoa.
- `guests.export_delete`: exportar e anonimizar, como na 5A.
- Hotel suspenso (`ALLOWED_WHEN_SUSPENDED` não muda): documentos, ficha e FNRH usam
  `allowWhenSuspended: true` (operação de hóspede já hospedado e obrigação legal); envio manual de
  mensagens não 🟡.

## 7. Ambiente, deploy, observabilidade e o que fica para quem constrói

### 7.1 Envs novas

Todas opcionais. Em `src/env.ts` (`envObject` + `superRefine`): grupos "todas ou nenhuma" e a
exigência de `PAYMENTS_ENCRYPTION_KEY` quando qualquer grupo estiver ligado. As de plataforma do
WhatsApp são lidas a cada chamada (como `MP_PLATFORM_*`) para os testes ligarem e desligarem, mas
validadas no boot.

| Variável | Uso |
| --- | --- |
| `WHATSAPP_PHONE_NUMBER_ID`, `WHATSAPP_ACCESS_TOKEN`, `WHATSAPP_APP_SECRET`, `WHATSAPP_VERIFY_TOKEN` | Número do Phzm (todas ou nenhuma) |
| `WHATSAPP_GRAPH_VERSION` | Padrão `v25.0` 🟡 (suportada até 2028; trocar quando a Meta descontinuar) |
| `WHATSAPP_FAKE` | `1` liga o fake (trava de produção do `MP_FAKE`). Com o fake ligado, `WHATSAPP_APP_SECRET` pode vir sozinho, fora do grupo "todas ou nenhuma", para o E2E assinar o webhook |
| `FNRH_BASE_URL` | `https://hom-lowcode.serpro.gov.br/FNRH_API/rest/v2` ou `https://fnrh.turismo.serpro.gov.br/FNRH_API/rest/v2`. Ausente = FNRH desligada no servidor |
| `FNRH_FAKE` | `1` liga o fake |
| `STORAGE_DRIVER` | `disk` ou `s3`. Ausente = documentos desligados |
| `STORAGE_DIR` | Padrão `/data/uploads` |
| `S3_ENDPOINT`, `S3_BUCKET`, `S3_ACCESS_KEY_ID`, `S3_SECRET_ACCESS_KEY` | Driver `s3` (todas exigidas com `STORAGE_DRIVER=s3`) |
| `S3_REGION` | Padrão `auto` (R2) |
| `STORAGE_FAKE` | `1` liga o `MemoryStorage` |

- `.env.example`: corrigir os rótulos ("Fase 4"/"Fase 5" → "Fase 5B"), tirar o
  `FNRH_BASE_URL=https://example.invalid/fnrh`, acrescentar as novas. README: tabela de envs
  atualizada.
- `playwright.config.ts`: `WHATSAPP_FAKE=1`, `WHATSAPP_APP_SECRET=<segredo de teste>`,
  `FNRH_FAKE=1`, `STORAGE_DRIVER=disk` e `STORAGE_DIR=<diretório temporário>` no `webServer`. O
  disco (e não o `MemoryStorage`, que é por processo) testa o driver real e é visto pelo web e
  pelo helper do E2E (§8.3).
- `.railway/railway.ts`: as envs entram com `preserve()` no web e referência no worker; no
  Railway o driver é `s3` (um volume não serve a web e worker juntos).
- Nenhuma credencial FNRH em env: é por hotel, no banco, cifrada.

### 7.2 Piloto Oracle

- `deploy/oracle/docker-compose.yml`: volume nomeado `uploads` montado em `/data/uploads` no
  `web` e no `worker`. O `Dockerfile` cria `/data/uploads` com dono `node` antes do `USER node`
  (o volume novo herda o dono). `.env` do piloto: `STORAGE_DRIVER=disk`.
- `deploy/oracle/backup.sh` passa a gravar `phzm-uploads-<data>.tar` com o conteúdo do volume,
  **só na execução do cron** (flag `--with-uploads` no crontab; o backup que o `auto-deploy.sh`
  roda antes de cada deploy continua só com o dump). Leitura sem depender do worker estar de pé:
  `docker run --rm -v phzm_uploads:/data/uploads:ro -v "$dir":/out busybox tar -cf
  /out/phzm-uploads-<data>.tar -C /data uploads` (o nome real do volume é conferido com
  `docker volume ls` na tarefa). `tar` sem gzip: os bytes já estão cifrados e não comprimem.
  Retenção de 14 dias para os dois padrões (`phzm-*.sql.gz` e `phzm-uploads-*.tar`). Falha no
  tar dos uploads registra no log e não derruba o script (`|| echo ...`). O comentário do script
  repete que sem a `PAYMENTS_ENCRYPTION_KEY` nada se lê e que a cópia para fora do servidor
  continua manual.
- Webhook da Meta: `https://<domínio do piloto>/api/webhooks/whatsapp` (o Caddy já termina TLS
  com certificado válido, que a Meta exige).

### 7.3 Worker

Filas novas em `QUEUES` e `registerJobs`, cada uma com teste de agendamento em `worker.test.ts`:

| Fila | Cron | Faz |
| --- | --- | --- |
| `messages.send` | `* * * * *` | Envia o outbox de WhatsApp e e-mail |
| `messages.reminders` | `5 * * * *` | Lembrete/pré-check-in a partir das 10h locais, avaliação pós-estadia |
| `fnrh.submit` | `* * * * *` | Processa `fnrh_submission`; devolve a `PENDING` as `PROCESSING` presas |
| `fnrh.import-precheckins` | `*/30 * * * *` | Importa pré-check-ins do gov.br |
| `fnrh.domains-refresh` | `0 5 * * *` | Atualiza `fnrh_domain` |
| `documents.purge` | `*/15 * * * *` | Marca órfãos, apaga objetos marcados e arquivos sem linha; limpa `paramsEnc` antigo |
| `guests.retention` | `30 4 * * *` | Prazo dos documentos, anonimização automática e backfill dos `*Lookup` |

Assinatura dos handlers: `(deps: JobDeps, ownerDb: OwnerQuery = ownerQuery())`, com `JobDeps`
ganhando `whatsapp?`, `fnrh?`, `storage?`, `email?` (os `get*` como padrão). Cada job confere se a
integração está configurada antes de agir, faz try/catch por hotel e por item, não relança nas
varreduras e atualiza a mensagem de início em `src/worker/index.ts`.

### 7.4 Observabilidade

- Log só em JSON `{event, tenantId, code}` (padrão do webhook do MP), sem telefone, CPF, e-mail,
  nome, conteúdo de mensagem, payload da FNRH, chave de objeto ou credencial.
- `lastError` e `last_error` guardam só códigos curtos (`FNRH_400_cpf`, `WA_131026`,
  `STORAGE_UNAVAILABLE`), até 64 caracteres.
- Sentry (`scrubEvent` já remove corpo, query, headers, usuário e breadcrumbs): alertas por
  código para `WA_UNAUTHORIZED`, `WA_TEMPLATE`, `FNRH_UNAUTHORIZED` em massa e
  `STORAGE_UNAVAILABLE`. Um teste confere que o `router_path` das rotas novas (upload do
  pré-check-in, documentos do painel, webhook) não leva token nem id.
- **Mensagens de exceção.** `scrubEvent` não limpa `exception.values[].value`, e erros de
  validação do Prisma copiam os argumentos (nome, telefone, e-mail) na mensagem. Duas medidas:
  (1) os jobs e rotas novos capturam por item e mandam ao Sentry só `{event, tenantId, code}`,
  com uma `Error` nova sem a mensagem original; (2) `scrubEvent` passa a trocar por `[removido]`
  a `value` de exceções cujo `type` começa com `PrismaClient` e qualquer `value` acima de 300
  caracteres. Teste unitário do scrub com uma mensagem de validação do Prisma que contém telefone.
- Contadores visíveis ao hotel (Hoje, Configurações).

### 7.5 O que fica para quem constrói

- Layout fino dos cartões, desde que siga o painel, os skeletons e o padrão mobile.
- Redação final dos templates para a Meta, mantendo nomes, variáveis e categoria utility.
- Ordem das tarefas dentro de cada frente, desde que cada tarefa termine verde e a ordem entre
  frentes (§1) se mantenha.
- Mapa final de rótulos em português dos domínios.
- Mensagens de erro no tom das existentes.

### 7.6 O que o dono do produto precisa fazer (físico)

1. **Documentos no piloto:** nada além do deploy (o volume nasce sozinho). Opcional: copiar os
   backups para fora da VM.
2. **WhatsApp:** portfólio da Meta verificado (CNPJ), número dedicado que não esteja no app do
   celular, app Meta com o produto WhatsApp, token de usuário de sistema permanente, os 7
   templates (§5.5.3) submetidos e aprovados em `pt_BR`, webhook apontado para o piloto com o verify token,
   e as envs no `.env` do piloto. Rodar `pnpm wa:smoke` (envia `reserva_confirmada` para um número
   de teste e confere o status pelo webhook).
3. **FNRH:** o hotel piloto, com gov.br e Cadastur, gera a chave no sistema FNRH (homologação
   primeiro), informa o CPF do responsável, e o servidor roda com `FNRH_BASE_URL` de homologação.
   Rodar `pnpm fnrh:smoke` e o checklist §8.4. Só depois trocar para produção.
4. **R2 (quando quiser):** bucket privado, token S3 com escrita só nele, envs `S3_*` e
   `STORAGE_DRIVER=s3`. A cópia dos arquivos do disco para o bucket (`pnpm storage:copy`) é
   escrita quando o R2 for contratado (§2).

## 8. Verificação

### 8.1 Unitários

- `verifyMetaSignature` (válida, inválida, sem prefixo, tamanho diferente) e o GET de verificação.
- Detecção de tipo por bytes; `assertObjectKey` recusando `..`, hífens soltos e UUID frouxo;
  `DiskStorage` recusando link simbólico e caminho fora da raiz; `sealBound`/`openBound`
  recusando AAD diferente; `sealBytes` ida e volta; `lookupHash` estável; `normalizeWaId` com e
  sem o nono dígito; `assertSameOrigin`.
- `scrubEvent` com mensagem de validação do Prisma contendo telefone; código `FNRH_400_<campo>`
  recusando um corpo de erro com CPF.
- `fnrhReady` (menor só com documento do responsável, DNI recusado, código inativo) e
  `reconcileFnrh` por estado (check-in, check-out sem registro, registro cancelado, hóspede
  excluído, sem conexão).
- `HttpWhatsAppClient`, `HttpFnrhClient` e `S3Storage` com `vi.stubGlobal('fetch')`: headers
  (Bearer, Basic, `cpf_solicitante`, SigV4), mapa de erros, nada de token ou corpo na mensagem de
  erro.
- `buildRegisterBody` e `toFnrhPessoa` (brasileiro, estrangeiro com passaporte, menor com
  responsável, com e sem dados sensíveis, residente fora do Brasil).
- Mapa de status monotônico do WhatsApp; espera entre tentativas; escolha `pre_checkin` vs
  `lembrete_checkin` (com e sem link vigente); `fichaStatus` com código inativo; parse do
  pré-check-in do gov.br só preenchendo vazios e descartando raça e deficiência.
- `parseEnv` com os grupos "todas ou nenhuma".

### 8.2 Integração (banco real, clientes falsos)

- RLS das seis tabelas por hotel no molde de `fase5a-schema.test.ts` (isolamento, insert
  cruzado `42501`, FK composta `23503`, únicos `23505`, app sem contexto vê 0); privilégios das
  globais (o papel do app tenta gravar em `fnrh_domain` e em `whatsapp_suppression` e recebe
  `42501`); as funções SECURITY DEFINER; `rls-structure.test.ts` passa sem mudança (ou ganha as
  duas globais na lista de exceções).
- Upload pelo painel e pelo pré-check-in com `MemoryStorage`: só a chave no banco, bytes cifrados
  no storage, recusa de tipo falso e de 10 MB + 1, recusa sem consentimento, hotel A não vê
  documento de B, recepção vê, Limpeza recebe 403, `Origin` de fora recebe 403,
  `guest.document_viewed` gravado antes da leitura, PDF sai como `attachment`, rate limit do
  token, teto do pré-check-in, slot fora do limite recusado, slot de adulto sem
  `companionAuthorized` recusado.
- Pré-check-in com acompanhantes: documentos por `slot` ligados aos `Guest` certos no envio;
  link reemitido não liga arquivo do token antigo (vira `ORPHAN`); anonimizar com arquivo solto
  não falha e marca o arquivo; acompanhante já cadastrado no balcão casado pelo documento sem
  duplicar; limite estourado recusado; modo `REQUIRED` recusando adulto sem documento.
- Sensíveis: sem consentimento, ignorados; adulto acompanhante pelo link recusado; menor com
  `GUARDIAN`; revelar audita; Limpeza recusada.
- Mensagens: confirmação de depósito enfileira WhatsApp (com opt-in) e e-mail; sem opt-in, só
  e-mail; evento repetido não duplica; `messages.send` com `FakeWhatsApp` passa a `SENT`;
  webhook assinado leva a `DELIVERED`/`READ` e não volta; assinatura inválida → 401 sem gravar;
  "PARAR" depois de mensagens de dois hotéis grava a supressão e cancela as filas dos dois;
  "VOLTAR" remove; resposta automática uma vez por dia, enviada inline e registrada com
  `guestId`; hotel suspenso cancela o WhatsApp; hotel sem `whatsappContact` usa a variante
  `_sem_contato`; lembrete rodando duas vezes não duplica nem gira o link vigente.
- FNRH com `FakeFnrh`: check-in cria `REGISTER`, o job envia e grava os ids; ficha incompleta →
  `BLOCKED` → completar a ficha (pelo balcão **e** por pré-check-in enviado depois do check-in) →
  `PENDING` → `SENT`; acompanhante excluído não vai no corpo; check-out com `REGISTER` `SENT` →
  `CHECKOUT` com o `checked_out_at` gravado; check-out sem registro → um `REGISTER` com
  `CHECKOUT_REALIZADO`; check-out com o `REGISTER` em voo → `CHECKOUT` criado depois do `SENT`;
  `PROCESSING` preso volta a `PENDING`; desconectar → `BLOCKED`/`SEM_CONEXAO` e reconectar →
  `PENDING`; "Enviar ao governo" reativa uma linha `CANCELLED`; 401 → `NEEDS_RECONNECT` e linhas
  `BLOCKED`; 503 → nova tentativa com espera; 400 → `FAILED` com código; importação de
  pré-check-in casando por CPF sem sobrescrever e contando ambíguos; refresh de domínios
  desativando código sumido.
- LGPD: exportar inclui os blocos novos; anonimizar apaga sensíveis, marca documentos (inclusive
  soltos) e o expurgo remove do storage; anonimização recusada com envio FNRH pendente; retenção
  automática cancelando `FAILED`/`BLOCKED` antigos antes de anonimizar; backfill dos `*Lookup`
  em hotel sem FNRH.
- Migração: códigos antigos mapeados; sem equivalente ficam e aparecem como faltantes; backfill
  de `reservation_guest` com um principal por reserva.
- `actions-auth.test.ts` com todas as actions da §6.3, testes próprios das rotas do painel;
  `worker.test.ts` com os sete crons.

### 8.3 E2E (Playwright, fakes ligados, viewport 390×844)

Os fakes valem por processo. Os jobs (`messages.send`, `fnrh.submit`) e a entrega simulada rodam
num helper novo, `tests/e2e/support/integrations-helper.ts` (`node --import tsx`, no molde de
`billing-helper.ts`), com `FakeWhatsApp` e `FakeFnrh` próprios e o mesmo banco. O webhook é
exercitado por HTTP, assinado com o `WHATSAPP_APP_SECRET` de teste do `playwright.config.ts`.
Documentos usam `STORAGE_DRIVER=disk` num diretório temporário, visto pelo web e pelo helper.

- Recepção anexa a foto do documento na ficha (`setInputFiles`), abre "Ver" e apaga; anexa um
  PDF e o "Baixar" entrega o arquivo.
- Pré-check-in público com um acompanhante, foto e dados opcionais; a recepção vê a ficha
  completa dos dois.
- Reserva confirmada → cartão "Mensagens" mostra a confirmação → o helper roda o envio e o teste
  manda o webhook de entrega assinado → "Entregue".
- Configurações → FNRH: conectar (fake), check-in, helper roda o job, cartão mostra "Enviada".
- `ical.spec.ts` corrigido, rodado 5 vezes seguidas sem falha antes do merge.
- `expectMobileFriendly` em todas as telas novas.

### 8.4 Checklist manual fora da CI

- Meta: cada template aprovado como utility; envio real para um número de teste; webhook de
  status chegando; "PARAR" e resposta automática; mensagem para número sem WhatsApp vira "Não
  entregue".
- FNRH homologação: conferir os itens 🟡 **a validar** (§4, §5.3.1, §5.3.2, §5.3.3, §5.4.2,
  §5.4.4), registrar um check-in completo com acompanhante menor, check-out, um acompanhante
  incluído depois do registro (`ADD_GUEST`), um pré-check-in feito no gov.br e importado (e
  conferir se o governo duplicou a pessoa no `REGISTER`). Registrar o resultado numa seção
  "Decisões depois da homologação" desta spec.
- Meta: `from` de um celular brasileiro chega com ou sem o nono dígito, e o PARAR acha o número.
- Piloto: upload real pelo celular (iPhone e Android), baixar um PDF no Android e no iPhone,
  backup com o tar dos uploads e restauração num ambiente de teste.

Gate completo do `AGENTS.md` antes da `main` (`format:check`, `lint`, `typecheck`, `test`,
`build`, `playwright test`, `db:drift`).

## 9. Decisões depois da revisão (2026-12-22)

Três revisões (construtor, segurança e LGPD, aderência) leram esta spec. O que mudou e o que foi
recusado:

**FNRH**

- Caminho único `POST /hospedagem/registrar`. Saíram `NO_SHOW`, `CANCEL`, `LINK_GUEST`, `CHECKIN`
  separado e o vínculo do `hospede_id` importado (§2, §4, §5.3.3). Motivo: com o registro só no
  check-in, no-show e cancelamento nunca tinham o que informar, e o caminho `/reservas` servia só
  a um caso ainda 🟡 a validar.
- **Recusado:** criar a operação `CREATE_RESERVATION` e seguir por `/reservas` quando há
  pré-check-in do gov.br (revisão do construtor). Preferimos a simplificação da revisão de
  aderência: a importação só preenche a ficha local. O risco (o governo duplicar a pessoa) virou
  item do checklist de homologação; se acontecer, o vínculo volta numa fase seguinte.
- Regra única `reconcileFnrh` pelo estado atual, chamada por todos os escritores de ficha e de
  hóspedes, por conectar e desconectar, pelo botão manual e pelo job. Resolve o rearme de
  `BLOCKED`, o check-out sem registro (um `REGISTER` com `CHECKOUT_REALIZADO`), o `CHECKOUT` que
  dependia de um `REGISTER` cancelado e a reativação de linhas `CANCELLED`/`FAILED`.
- `reservation.checked_in_at`/`checked_out_at` novos; o envio nunca usa `now`.
- `fnrhReady` única em `ficha-rules.ts`; o job confere de novo antes de enviar. Um hóspede sem
  ficha pronta trava o registro, com o nome na tela, e a recepção pode excluí-lo do envio.
- **Recusado:** travar o envio com `FALTAM_ACOMPANHANTES` quando há menos fichas que
  `adults + children` (revisão de aderência). Travar para sempre é pior que enviar quem está
  cadastrado; o cartão avisa e as contagens saem dos hóspedes enviados.
- `PROCESSING` preso volta a `PENDING` em 10 min. Desconectar apaga a credencial e passa as
  linhas a `BLOCKED`/`SEM_CONEXAO`. "Testar conexão" usa `GET /reservas`. `FNRH_400_<campo>` só
  com lista fechada de campos. Corpo do `REGISTER`: sem `numero_reserva_ota`, contagens por idade,
  datas pela menor entrada e maior saída.
- Domínios semeados listados na §5.4.1, PDF do manual copiado para `docs/superpowers/refs/`, lista
  explícita de obrigatórios na §5.4.4 (os `required` do swagger estão errados).
  `REVOKE` de escrita em `fnrh_domain` e tirada a menção a `plan`/`holiday_national`.
- Backfill dos `*Lookup` para todos os hotéis no `guests.retention`; pré-check-in ambíguo não é
  importado; raça e deficiência do governo são descartadas na importação.
- Retenção cancela `FAILED`/`BLOCKED` antigos antes de anonimizar, com aviso em Hoje.

**Documentos**

- Upload em quatro passos, sem HTTP dentro de transação; `readLimited` devolve bytes; `consent`
  na query; `assertSameOrigin` nas rotas do painel; PDF sai como `attachment`.
- Documento ligado ao token do upload; link reemitido torna órfãos os soltos; FK
  `pre_checkin_id` `SET NULL`; anonimizar pega os soltos da reserva.
- Órfão redefinido (pré-check-in enviado, vencido, reemitido ou apagado), `listKeys` só no disco
  com mtime de 1 h, teto por pré-check-in, slot validado, piso de 2 GB livres no disco.
- Modo `REQUIRED` definido; sem storage vale `OFF`.
- UUID estrito, conferência do caminho resolvido e sem seguir symlink.
- Backup dos uploads só no cron, com `docker run` de leitura, `tar` sem gzip, retenção dos dois
  padrões e falha que não derruba o deploy.

**Acompanhantes e sensíveis**

- Helper `reservationGuests` trata `Reservation.guestId` como principal quando falta a linha.
  **Recusado:** a trigger `AFTER INSERT ON reservation` (opção b do construtor). Motivo: lógica
  escondida no banco; o helper cobre os seeds sem mudá-los.
- Conciliação do pré-check-in com os acompanhantes do balcão (casa pelo documento, limite conta
  o principal).
- Sensíveis: só o próprio titular ou o responsável pelo menor, com `consented_by`. Documento de
  acompanhante adulto pelo link exige a caixa de autorização.

**WhatsApp e e-mail**

- `guest.phone_lookup` (HMAC) e `normalizeWaId` com o nono dígito. **Recusado:** casar o opt-out
  por `Guest.phone` em claro sem coluna nova (revisões do construtor e de aderência). Motivo: o
  `to_lookup` do outbox e a supressão global já trabalham com o HMAC, e um só formato evita erro
  de normalização entre lugares.
- **Recusado em parte:** guardar também o `contacts[0].wa_id` devolvido pela Meta (revisão de
  segurança). A normalização cobre o caso conhecido; o checklist da Meta confere, e se aparecer
  outro formato a coluna entra depois.
- PARAR vale para todos os hotéis (supressão global com funções SECURITY DEFINER); "VOLTAR"
  desfaz.
- Mensagens de sessão (resposta automática, confirmações) enviadas inline pelo webhook, com
  registro final no `message_log`. **Recusado:** pôr essas mensagens no outbox com `guestId`
  (revisão do construtor). Motivo: o remetente pode não ser hóspede ou ser vários, e o número em
  claro só existe no corpo recebido.
- Variantes `_sem_contato` para hotel sem `whatsappContact`; botão "Avaliar" por
  `<APP_URL>/avaliar/<slug>`. **Recusado:** apontar "Falar com a pousada" para a página pública da
  reserva (revisão de aderência). Motivo: `Reservation.publicToken` é opcional, e reservas do
  balcão não têm essa página.
- Lembrete a partir das 10h, chave de idempotência sem token, sem girar link vigente recente;
  `issuePrecheckinToken` extraído. Chave do `link_pagamento` sem token em claro.
  `Idempotency-Key` no Resend.
- Textos de privacidade: operadores, transferência internacional, FNRH como obrigação legal.

**Escopo, testes e observabilidade**

- Saíram da 5B: `/admin/integracoes`, `pnpm storage:copy`, `WHATSAPP_WABA_ID` e o filtro de
  reservas.
- `actions-auth`: route handlers com teste próprio; módulos novos em `MODULES`;
  `FRONT_DESK_ALLOWED` para as actions da Recepção.
- E2E: helper de integrações em processo próprio, segredo de teste do webhook, storage em disco.
  `expectMobileFriendly` criado na primeira tarefa; `publicInput` e `fichaSchemaFor` com os nomes
  certos.
- `scrubEvent` limpa mensagens de exceção do Prisma e longas; o teste de `router_path` substitui a
  "lista de rotas" que não existe; "seis tabelas por hotel" mais as globais.
