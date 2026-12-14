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
tipo do framework, indicadores de trabalho/falha/sucesso e duração. Não há
identificadores de usuário/token/documento, IP, user agent, input, resultado,
contexto, mensagem de erro ou stack. A operação é o nome registrado no router
tRPC ou o caminho estático do contrato v1, nunca a URL recebida. O logger desses
eventos escreve JSON diretamente no stdout, sem herdar bindings nem o transporte
pretty/arquivo do logger geral. Cada evento ocupa uma linha.

Os antigos `info` de passagem/parâmetros no logger do procedimento não são
encaminhados. Cada `warn`/`error`/`fatal` nesse logger vira
`documenso.rpc.diagnostic`, sem copiar argumentos ou bindings de filhos. Também
marca falha no resumo, mesmo se o resolver tratar o erro e retornar sucesso.
Diagnósticos assíncronos posteriores ao retorno continuam sendo registrados.
O callback dos adapters emite `documenso.rpc.adapter_failure`, inclusive para
falhas anteriores ao middleware (rota inexistente/contexto inválido). Portanto,
uma falha pode ter diagnóstico, resumo e evento do adapter: são eventos distintos,
sem deduplicação que esconda falhas.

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

Resultado local: 21 testes passaram tanto no config focado quanto no config da
biblioteca; typecheck focado passou com os dois arquivos incluídos conferidos.
Biome passou nos 16 arquivos de código/config alterados, com um aviso preexistente
de `useAwait` em `files.helpers.ts:94`. `git diff --check` passou e nenhum arquivo
alterado contém CR. Dependências foram instaladas pelo lockfile com `npm ci`,
patch-package aplicado e Prisma gerado com URLs sintéticas locais, sem conexão.

Os testes carregam o bloqueio TCP/TLS/fetch antes dos módulos de serviço e provam
o bloqueio com tentativas que precisam falhar. Usam somente dados sintéticos,
mocks de autenticação/Prisma e callers locais, sem assinatura/envio real. A suíte
também roda sob `packages/lib/vitest.config.ts`; o bloqueio e os spies são
restaurados ao terminar. O config focado de tipos inclui explicitamente o novo
emissor e o bloqueador de rede; não equivale a typecheck do app inteiro. Os testes
de integração passam pelos middlewares reais, mas não inicializam o servidor
completo nem validam visualmente a UI. A CI existente da ponte não seleciona
automaticamente este novo teste em `utils`; o comando focado deve integrar a
revisão antes do merge. Nenhum workflow foi alterado.

Antes de publicar: revisão independente, checks proporcionais do repositório e
ensaio do app em stack isolada com efeitos externos bloqueados. O bootstrap do
router inicia telemetria, licença, jobs, host e migrações de contas; por isso não
foi iniciado contra configurações/serviços reais nesta tarefa. Build global,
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
