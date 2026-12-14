# Logs de runtime de tRPC e API

## Base e diagnóstico

Consulta somente leitura em 14/12/2026 confirmou o contêiner
`documenso-documenso-1` em execução, sem reinícios, com a imagem
`ghcr.io/semog-tech/documenso@sha256:95710b14a64144ae51141768b1ce5c2ef359fd4fa0e11deb83d3fcf60553763b`.
A label `org.opencontainers.image.revision` aponta para
`02beae9ce606073bbbf0b8cda42440d82229bfa4` no fork `semog-tech/documenso`.
A base da correção é `5d250c431606025f25a5dc735c150313c06293d9`, da branch
`leandrosemog/documenso-2.18`: a única diferença para a revisão instalada é
documentação em `AGENTS.md` e `CLAUDE.md`. Não foi usada a `main` upstream.

A medição agregada está em
[semogapp#1129](https://github.com/semog-tech/semogapp/issues/1129#issuecomment-7650833900).
Não foram lidas nem armazenadas linhas de logs ou valores pessoais para este patch.
O código compilado instalado de `packages/lib/utils/logger.js` e
`packages/trpc/utils/trpc-error-handler.js` foi conferido por SSH.

O middleware emitia `position: trpcProcedure` antes de cada procedimento e os
resolvers emitiam parâmetros, mesmo em consultas rápidas. O teste com um caller
tRPC real reproduziu duas emissões para uma leitura sintética. O logger geral
pode usar `pino-pretty`, que expande objetos em várias linhas; a configuração
de ambiente da produção não foi consultada. O handler de erro também copiava
erro/contexto e podia repetir o evento. A API v1 tinha um log inicial semelhante.

## Critério e formato

`createRuntimeOperation` mede o tempo monotônico antes da autenticação e envolve
todo o procedimento, incluindo validação de entrada/saída. Uma leitura rápida,
sem trabalho nem falha, fica silenciosa. O limite é **maior ou igual a 2.000 ms**,
comparado sem arredondamento. Os retornos, erros, headers, autenticação, quotas,
polling e efeitos do procedimento continuam os mesmos.

O resumo `documenso.rpc.completed` tem somente operação registrada, origem,
tipo do framework, indicadores de trabalho/falha/sucesso, duração e, nas falhas,
código técnico permitido e status HTTP selecionado. Não há
identificadores de usuário/token/documento, IP, user agent, input, resultado,
contexto, mensagem de erro ou stack. A operação é o nome registrado no router
tRPC ou o caminho estático do contrato v1, nunca a URL recebida. O logger desses
eventos escreve JSON no stdout Docker, sem herdar bindings nem o transporte
pretty do logger geral. Se `NEXT_PRIVATE_LOGGER_FILE_PATH` estiver configurado,
também mantém uma cópia JSON no mesmo arquivo, com escrita síncrona para esses
eventos selecionados. O destino de arquivo não é perdido silenciosamente e não
substitui o stdout que alimenta a coleta Docker. Essa decisão veio da inspeção
do código do logger; não foi necessário consultar valor nem existência dessa
variável em produção. Cada evento ocupa uma linha em ambos os destinos.

Os antigos `info` de passagem/parâmetros no logger do procedimento não são
encaminhados. Cada `warn`/`error`/`fatal` nesse logger vira
`documenso.rpc.diagnostic`, sem copiar argumentos ou bindings de filhos. Também
marca falha no resumo, mesmo se o resolver tratar o erro e retornar sucesso.
Diagnósticos assíncronos posteriores ao retorno continuam sendo registrados.
Os códigos vêm exclusivamente de instâncias conhecidas de `TRPCError` e
`AppError`, confrontados com uma lista permitida: enum do tRPC, enum `AppErrorCode`
e o literal fixo `ACCOUNT_DISABLED` da guarda de autenticação. Outros valores
viram `UNKNOWN_ERROR`/`INTERNAL_SERVER_ERROR`. Em respostas HTTP sem exceção,
o código fixo é `HTTP_ERROR`, com status inteiro entre 400 e 599. Não entram
`name`, mensagem, stack, propriedades arbitrárias nem árvores de `cause`;
somente uma `cause` que seja `AppError` conhecido permite o código dessa classe.
Diagnósticos reconhecem o erro direto ou nos campos próprios `err`/`error`, sem
invocar getters nem serializar o objeto.

Recusas esperadas (`UNAUTHORIZED`, `NOT_FOUND`, `BAD_REQUEST`, códigos conhecidos
de AppError sem status efetivo 5xx) ficam em `info`. Erro interno/desconhecido ou 5xx fica
em `error`; warnings genéricos continuam `warn`. O resumo preserva falha tratada,
mesmo com `success: true`, com seu código técnico selecionado.
Para AppError direto ou em `cause` conhecido de TRPCError, status explícito válido
tem prioridade; sem ele, a seleção reutiliza
`genericErrorCodeToTrpcErrorCodeMap` do módulo AppError, o mesmo mapa do
`errorFormatter`, sem uma cópia local. Só depois vêm status HTTP disponível no
contexto e o fallback 400. Assim `MISSING_ENV_VAR`, `RETRY_EXCEPTION` e
`SCHEMA_FAILED` recebem 500/error e `NOT_IMPLEMENTED` recebe 501/error mesmo sem
status explícito. O teste passa pelo middleware e adapter HTTP reais para os
quatro códigos, conferindo HTTP e evento sem imprimir mensagens ou logs.
O adapter deixa de duplicar uma falha já resumida: um WeakSet reconhece a mesma
instância, consumida uma vez no callback, sem alterar o objeto de erro/retorno.
Se não houve resumo (rota inexistente/contexto inválido, antes do middleware),
o callback emite `documenso.rpc.failed` com código e nível proporcional, sem path.
Diagnóstico explícito e resumo continuam eventos distintos; o adapter não cria
uma terceira linha nem transforma recusa esperada em alerta de nível error.

Falhas de leitura em `files.helpers.ts` usam
`documenso.files.storage_read_failed` diretamente no logger seguro, com código
selecionado. Isso vale também para `/api/files/token/:token/...`, que não passa
pelo middleware de download v2. O evento nunca usa o logger da requisição, cujo
`requestPath` pode conter uma credencial, IP e user agent. As respostas 404,
headers e o despacho entre PDF estático e parcial permanecem iguais.

Evidências para a classificação:

- tRPC 11 usa `opts.type`, definido por `.query()`/`.mutation()` no builder.
  `callRecursive` devolve `MiddlewareResult.ok`, inclusive para exceções dos
  middlewares seguintes; não basta observar apenas `catch`. O adapter instalado
  `trpc-to-openapi` passa `procedure.type`, também na API v2. O método HTTP ou o
  nome de um procedimento não decide seu tipo.
- Toda mutação é preservada conservadoramente, inclusive tentativa recusada ou
  retorno sem alteração. Não se presume que um resultado válido significa que
  nenhuma escrita aconteceu.
- `embeddingPresign.getMultiSignDocument` é uma query que chama `viewedDocument`:
  grava auditoria e pode atualizar destinatário/disparar webhook. Sua meta
  `runtimeHasWork: true` preserva essa atividade. Novas queries com efeitos devem
  declarar essa meta. A reconciliação em `enterprise.getSubscription` ocorre no
  caminho de erro, já preservado pelo diagnóstico do logger.
- Na API v1, `appRoute.method/path` vêm do contrato ts-rest instalado, conforme
  `AppRouteImplementation`, não de valores da URL. GET identifica query;
  POST/PATCH/DELETE identificam mutação no contrato atual.
- A autenticação por token, em **v1 e v2**, chama
  `assertOrganisationRatesAndLimits` com `count: 1`. `checkMonthlyQuota` faz
  upsert mesmo para cota ilimitada e pode agendar alerta; a autenticação também
  pode atualizar `lastUsedAt`. Por isso essas chamadas mantêm `hasWork: true`,
  inclusive GETs rápidos. A decisão é conservadora mesmo no bypass de quota;
  não se declara que essas chamadas são leituras sem efeitos. A falha assíncrona
  de atualização de `lastUsedAt` tem evento próprio seguro.
- Os quatro downloads de v2/v2-beta em `download.ts` contornam tRPC para gerar
  PDFs ou servir bytes; recebem middleware próprio e mantêm trabalho. A aplicação
  continua devolvendo os mesmos bytes/status/headers. O middleware fica nos quatro
  handlers, não num wildcard que duplicaria o resumo das outras rotas v2.

Esta alteração cobre os emissores de passagem/parâmetros e seus resumos de
operação. Não é uma auditoria geral de todo `console`/logger em bibliotecas,
jobs, outras rotas Hono ou UI. Os logs de domínio/auditoria no banco continuam
intactos. Falhas profundas que ainda usam o logger global ficam fora da seleção
de campos deste resumo; não se promete ausência de dados pessoais em todos os
logs históricos ou em todo o processo.

## Verificação e operação

```sh
node node_modules/vitest/vitest.mjs run --config vitest.runtime-logs.config.ts
node node_modules/typescript/bin/tsc --noEmit -p tsconfig.runtime-logs.json
node node_modules/typescript/bin/tsc -p tsconfig.runtime-logs.json --listFilesOnly
```

Resultado local final: 48 testes passam no config focado (os 35 casos anteriores
mais 13 regressões de classificação AppError);
o typecheck inclui explicitamente todos os 15 arquivos TS de integração/config/
teste alterados. `--listFilesOnly` confirmou todos e uma closure de 4.595 arquivos,
incluindo `apps/remix/server/router.ts`, appRouter e implementação API v1.
O typecheck real foi executado serialmente no Mac (aproximadamente 10,6 s,
2,4 GB de RSS e 3,2 GB de pico), como exceção documentada: este repo npm não está
na 4090 e o script remoto atual atende somente o semogapp/pnpm. Nenhum outro
trabalho pesado foi iniciado em paralelo. Uma primeira execução encontrou erros
de tipos nos novos overloads do bloqueador/destino/servidor; foram corrigidos.
Biome passou nos 16 arquivos de código/config alterados, com um aviso preexistente
de `useAwait` em `files.helpers.ts:95`. `git diff --check` passou e nenhum arquivo
alterado contém CR. Dependências foram instaladas pelo lockfile com `npm ci`,
patch-package aplicado e Prisma gerado com URLs sintéticas locais, sem conexão.

O teste instala o bloqueio em `vi.hoisted`, antes de qualquer import de aplicação,
e força a configuração de arquivo para vazia antes de carregar o logger.
Prova bloqueio TCP/TLS/HTTP/fetch e DNS (callback, promises e Resolver),
com tentativas que precisam falhar. Apenas a etapa de smoke permite IPs literais
de loopback; DNS externo continua bloqueado. Usam somente dados sintéticos,
mocks de autenticação/Prisma e callers locais, sem assinatura/envio real. A suíte
também roda sob `packages/lib/vitest.config.ts`; o bloqueio e os spies são
restaurados ao terminar. A reprodução de P1 usa caminho de destinatário sintético
e bindings equivalentes aos do router, storage falhando e os três modos original/
signed/pending; asserções de privacidade imprimem apenas booleanos e contagens.
Ao recolocar temporariamente a implementação anterior, os três testes falharam
(exit 1); restaurada a correção, passam. Há testes de nível/código/deduplicação
através do adapter HTTP real, falhas anteriores ao middleware, erro tratado e
espelhamento JSON em arquivo temporário e stdout.

Um servidor HTTP real Hono/tRPC é iniciado em `127.0.0.1` com porta efêmera e
testado via fetch de loopback, incluindo o helper real de arquivo com falha de
storage e a mesma forma de bindings da requisição; status/body/headers permanecem
corretos e os destinos de log não contêm os marcadores pessoais sintéticos.
Conexões externas continuam recusadas durante o smoke. O servidor e suas conexões
são fechados em `finally`; o arquivo de teste e seu diretório próprio são removidos.

O job `signing` existente em `.github/workflows/semog-check.yml` passa a rodar
typecheck real, lint desses arquivos e o config de testes de runtime. Não há
job/matriz/runner/permissão/segredo/ambiente novo nem build/publicação. O gatilho
pull_request cobre a branch de produção sem filtro de paths, incluindo alterações
em `utils` e no workflow. O job anterior medido durou 99 s, faturados como 2 min;
estima-se acréscimo de 10–30 s: total 109–129 s, ou **0–1 minuto faturado extra por
execução** pelo arredondamento ao minuto (até 120 s permanece em 2 min).
Essa é estimativa, não garantia de duração de runner hospedado.

Antes de publicar: revisão independente, checks proporcionais do repositório e
CI do novo SHA e eventual ensaio da stack completa com efeitos externos bloqueados. O bootstrap do
router inicia telemetria, licença, jobs, host e migrações de contas; por isso não
foi iniciado contra configurações/serviços reais nesta tarefa. A instalação local
atual não carrega `@documenso/skia-canvas` (`MODULE_NOT_FOUND` para o binário nativo),
e `server/main.js` exige artefatos de build que não foram gerados. Isso impede
de declarar validação completa do bootstrap/PDF; o smoke real cobre os imports,
middlewares e rotas alterados com fronteiras externas mockadas. Nenhum banco
foi conectado/migrado e nenhum envio/assinatura real foi iniciado. Build global,
merge e deploy não foram executados.

Depois de deploy autorizado, comparar apenas contagens agregadas por `evento`,
volume de linhas e estado/reinícios do contêiner. Não usar conteúdo bruto de logs
como evidência. A redução efetiva depende da proporção de leituras por sessão
rápidas sem trabalho; não há percentual prometido a partir da amostra histórica.

Rollback de fonte: reverter o commit desta PR na branch de produção e repetir a
verificação antes de publicar outra imagem. Não há migração de banco. Se houver
regressão após um deploy futuro, voltar primeiro ao digest conhecido acima pelo
procedimento operacional do fork; esse rollback restaura também o ruído antigo.
Nenhuma imagem/configuração de produção foi alterada por este patch.

Comandos da rodada de correção e resultados locais:

| Comando | Exit code | Resultado |
| --- | --- | --- |
| Vitest config runtime, filtro `storage failure on recipient token route`, com implementação antiga temporária | 1 esperado | 3 falhas booleanas de privacidade; fonte restaurada imediatamente |
| `vitest run --config vitest.runtime-logs.config.ts` | 0 | 48 testes, incluindo HTTP loopback real e regressões AppError |
| Vitest runtime, filtro `effective AppError status\|actual tRPC HTTP status\|explicit AppError statuses`, antes da correção | 1 esperado | 13 regressões reproduzidas somente com asserções booleanas |
| `vitest run --config packages/lib/vitest.config.ts --maxWorkers=1 packages/lib/utils/runtime-operation.test.ts` (rodada anterior) | 0 | 35 testes anteriores; não repetido sem necessidade nesta rodada |
| `tsc --noEmit -p tsconfig.runtime-logs.json` | 0 | Todos os 15 TS alterados e sua closure, incluindo teste |
| `tsc -p tsconfig.runtime-logs.json --listFilesOnly` | 0 | Inclusão dos 15 e dos três routers/implementação conferida |
| Comando Biome do novo passo do workflow, executado literalmente | 0 | 16 arquivos; um aviso preexistente |
| Parser YAML e comparação de job/runner/permissões/env | 0 | Mesmos job, runner, permissões e env; gatilho sem filtro de paths |
| `git diff --check` e inspeção CR dos alterados | 0 | Sem erro ou CR |

Na correção final de classificação, o typecheck dos mesmos 15 TS foi repetido
serialmente e o Biome dos dois arquivos TS alterados passou sem aviso. A CI já
inclui os novos testes pelo mesmo config, sem alteração adicional de workflow.
Os 13 casos novos cobrem AppError direto/cause, os quatro códigos internos,
recusas esperadas, desconhecido, 5xx explícito, override explícito válido e
rejeição de status inválido. Nenhum controle negativo de privacidade antigo ou
suíte extensa foi reexecutado nesta rodada.

A CI a avaliar é a execução automática do novo SHA desta rodada; o verde do SHA
anterior não aprova estas correções. A PR permanece em rascunho para nova revisão
independente. Nenhum navegador ou contêiner foi iniciado; o servidor de smoke e
suas conexões foram encerrados pelo teste, sem manter serviço local de propósito.
