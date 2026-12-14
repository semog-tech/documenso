import dns from 'node:dns';
import { mkdtemp, readFile, rm } from 'node:fs/promises';
import { get } from 'node:http';
import { connect } from 'node:net';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { Writable } from 'node:stream';
import { connect as connectTls } from 'node:tls';
import { TsRestRequest } from '@ts-rest/serverless';
import { Hono } from 'hono';
import { pino } from 'pino';
import { afterAll, beforeEach, expect, it, vi } from 'vitest';
import { z } from 'zod';
import type { HonoEnv } from '../../../apps/remix/server/router';
import { AppError, AppErrorCode } from '../errors/app-error';
import { createRuntimeOperation, createRuntimeOperationLogger, runtimeOperationLogger } from './runtime-operation';

const { restoreRuntimeLogsNetwork, allowRuntimeLogsLoopback } = await vi.hoisted(async () => {
  vi.stubEnv('NEXT_PRIVATE_LOGGER_FILE_PATH', '');
  return await import('../../../scripts/runtime-logs-network-block');
});
const { tokenLookup, storageRead, fieldRead } = vi.hoisted(() => ({
  tokenLookup: vi.fn(),
  storageRead: vi.fn(),
  fieldRead: vi.fn(),
}));
vi.mock('@documenso/auth/server/lib/utils/get-session', () => ({ getOptionalSession: vi.fn() }));
vi.mock('@documenso/lib/server-only/embedding-presign/verify-embedding-presign-token', () => ({
  verifyEmbeddingPresignToken: vi.fn(),
}));
vi.mock('@documenso/lib/server-only/pdf/generate-partial-signed-pdf', () => ({ generatePartialSignedPdf: vi.fn() }));
vi.mock('@documenso/lib/server-only/team/get-team', () => ({ getTeamById: vi.fn() }));
vi.mock('@documenso/lib/universal/upload/get-file.server', () => ({ getFileServerSide: storageRead }));
vi.mock('@documenso/lib/server-only/public-api/get-api-token-by-token', () => ({
  getApiTokenByToken: tokenLookup,
}));
vi.mock('@documenso/prisma', () => ({ prisma: { field: { findMany: fieldRead } } }));

const lines: string[] = [];
const sink = pino(
  new Writable({
    write(chunk, _encoding, done) {
      lines.push(String(chunk));
      done();
    },
  }),
);
vi.mock('@documenso/lib/utils/logger', () => ({ logger: pino({ level: 'silent' }) }));

afterAll(() => {
  vi.restoreAllMocks();
  restoreRuntimeLogsNetwork();
  vi.unstubAllEnvs();
});

beforeEach(() => {
  vi.restoreAllMocks();
  lines.splice(0);
  tokenLookup.mockResolvedValue({
    id: 1,
    user: { id: 1, name: 'Synthetic Local', email: 'synthetic@example.invalid', disabled: false },
    team: { id: 1, name: 'Synthetic Local Team' },
    teamId: 1,
  });
  vi.spyOn(runtimeOperationLogger, 'info').mockImplementation(sink.info.bind(sink));
  vi.spyOn(runtimeOperationLogger, 'warn').mockImplementation(sink.warn.bind(sink));
  vi.spyOn(runtimeOperationLogger, 'error').mockImplementation(sink.error.bind(sink));
});

const context = (source: 'app' | 'apiV2' = 'app') => ({
  logger: sink,
  user: null,
  session: null,
  teamId: undefined,
  req: new Request('http://localhost/api/trpc/localRead', {
    headers: { authorization: 'Bearer synthetic-local-token' },
  }),
  res: new Response(),
  metadata: { source, auth: null, requestMetadata: {} },
});

const events = (): Record<string, unknown>[] => lines.map((line) => JSON.parse(line));

it('mirrors safe JSON to an explicitly configured file and stdout without pretty formatting', async () => {
  const directory = await mkdtemp(join(tmpdir(), 'documenso-runtime-file-'));
  const output: string[] = [];
  const filePath = join(directory, 'runtime.jsonl');
  const destination = createRuntimeOperationLogger(filePath, {
    write: (line) => {
      output.push(line);
    },
  });
  try {
    destination.logger.info({ evento: 'local-test', count: 1 });
    await destination.close();
    const file = await readFile(filePath, 'utf8');
    expect(file === output.join('')).toBe(true);
    expect(file.trim().split('\n').length === 1).toBe(true);
    expect(JSON.parse(file).evento === 'local-test').toBe(true);
  } finally {
    await rm(directory, { recursive: true });
  }
});

it('blocks TCP, TLS, HTTP and fetch before application service modules load', async () => {
  expect(() => connect(443, 'example.invalid')).toThrow('LOCAL_TEST_NETWORK_BLOCKED');
  expect(() => connectTls(443, 'example.invalid')).toThrow('LOCAL_TEST_NETWORK_BLOCKED');
  expect(() => get('http://example.invalid')).toThrow('LOCAL_TEST_NETWORK_BLOCKED');
  await expect(fetch('https://example.invalid')).rejects.toThrow('LOCAL_TEST_NETWORK_BLOCKED');
  expect(() => dns.lookup('example.invalid', () => undefined)).toThrow('LOCAL_TEST_NETWORK_BLOCKED');
  expect(() => dns.resolve('example.invalid', () => undefined)).toThrow('LOCAL_TEST_NETWORK_BLOCKED');
  expect(() => dns.promises.lookup('example.invalid')).toThrow('LOCAL_TEST_NETWORK_BLOCKED');
  expect(() => dns.promises.resolveTxt('example.invalid')).toThrow('LOCAL_TEST_NETWORK_BLOCKED');
  expect(() => new dns.Resolver().resolveTxt('example.invalid', () => undefined)).toThrow('LOCAL_TEST_NETWORK_BLOCKED');
});

it.each([
  'original',
  'signed',
  'pending',
] as const)('storage failure on recipient token route (%s) never inherits request bindings', async (version) => {
  const { handleEnvelopeItemFileRequest } = await import('../../../apps/remix/server/api/files/files.helpers');
  const { DocumentStatus, DocumentDataType } = await import('@prisma/client');
  const path = `/api/files/token/SYNTHETIC_TOKEN_X/envelopeItem/local/download/${version}`;
  storageRead.mockRejectedValueOnce(new Error('SYNTHETIC_STORAGE_PRIVATE_MESSAGE'));
  fieldRead.mockResolvedValue([]);
  const requestLogger = sink.child({ requestPath: path, ipAddress: '192.0.2.42', userAgent: 'SYNTHETIC_UA_X' });
  const app = new Hono<HonoEnv>().get('/api/files/token/:token/envelopeItem/:id/download/:version', (c) => {
    c.set('logger', requestLogger);
    c.header('x-local-header', 'preserved');
    const common = {
      title: 'Local.pdf',
      documentData: { type: DocumentDataType.S3_PATH, data: 'local', initialData: 'local' },
      isDownload: true,
      context: c,
    };
    return version === 'pending'
      ? handleEnvelopeItemFileRequest({
          ...common,
          version,
          envelopeItemId: 'local',
          envelope: { id: 'local', status: DocumentStatus.PENDING, internalVersion: 2, recipients: [] },
        })
      : handleEnvelopeItemFileRequest({ ...common, version, status: DocumentStatus.COMPLETED });
  });
  const response = await app.request(`http://localhost${path}`);
  expect(response.status === 404).toBe(true);
  expect(response.headers.get('x-local-header') === 'preserved').toBe(true);
  expect(JSON.stringify(await response.json()) === JSON.stringify({ error: 'File not found' })).toBe(true);
  expect(lines.length === 1).toBe(true);
  expect(/SYNTHETIC|192\.0\.2\.42|requestPath|ipAddress|userAgent|stack|cause/.test(lines.join(''))).toBe(false);
  expect(events()[0].evento === 'documenso.files.storage_read_failed').toBe(true);
});

it.each([
  'UNAUTHORIZED',
  'NOT_FOUND',
  'BAD_REQUEST',
  'PAYMENT_REQUIRED',
  'INTERNAL_SERVER_ERROR',
  'SERVICE_UNAVAILABLE',
] as const)('HTTP tRPC failure %s has one summary with safe code and proportional level', async (code) => {
  const { procedure, router } = await import('../../trpc/server/trpc');
  const { handleTrpcRouterError } = await import('../../trpc/utils/trpc-error-handler');
  const { fetchRequestHandler } = await import('@trpc/server/adapters/fetch');
  const { TRPCError } = await import('@trpc/server');
  const app = router({
    failed: procedure.query(() => {
      throw new TRPCError({ code, message: 'SYNTHETIC_PRIVATE_MESSAGE' });
    }),
  });
  const response = await fetchRequestHandler({
    endpoint: '/api/trpc',
    req: new Request('http://localhost/api/trpc/failed'),
    router: app,
    createContext: () => context(),
    onError: (opts) => handleTrpcRouterError(opts, 'trpc'),
  });
  expect(response.status >= 400).toBe(true);
  expect(events().length === 1).toBe(true);
  expect(events()[0].errorCode === code).toBe(true);
  expect(events()[0].level === (code === 'INTERNAL_SERVER_ERROR' || code === 'SERVICE_UNAVAILABLE' ? 50 : 30)).toBe(
    true,
  );
  expect(lines.join('').includes('SYNTHETIC_PRIVATE_MESSAGE')).toBe(false);
});

it('keeps pre-middleware failures and selects only trusted codes', async () => {
  const { selectRuntimeFailure } = await import('./runtime-operation');
  const { handleTrpcRouterError } = await import('../../trpc/utils/trpc-error-handler');
  const { TRPCError } = await import('@trpc/server');
  handleTrpcRouterError(
    {
      error: new TRPCError({ code: 'BAD_REQUEST', message: 'SYNTHETIC_PRIVATE' }),
      ctx: undefined,
      path: 'SYNTHETIC_PRIVATE',
    },
    'trpc',
  );
  handleTrpcRouterError(
    {
      error: new TRPCError({
        code: 'INTERNAL_SERVER_ERROR',
        cause: new AppError(AppErrorCode.INVALID_REQUEST, { message: 'SYNTHETIC_PRIVATE' }),
      }),
      ctx: undefined,
      path: undefined,
    },
    'trpc',
  );
  const operation = createRuntimeOperation({ operation: 'local', source: 'app', type: 'query' }, sink);
  operation.logger.error({ err: new AppError(AppErrorCode.NOT_FOUND, { message: 'SYNTHETIC_PRIVATE' }) });
  operation.finish(true);
  const unsafe = selectRuntimeFailure({ code: 'SYNTHETIC_PRIVATE', name: 'SYNTHETIC_PRIVATE' });
  const custom = selectRuntimeFailure(new AppError('SYNTHETIC_PRIVATE'));
  expect(unsafe.errorCode === 'UNKNOWN_ERROR' && custom.errorCode === 'UNKNOWN_ERROR').toBe(true);
  expect(events().every((event) => event.level === 30)).toBe(true);
  expect(events().map((event) => event.errorCode)).toEqual([
    'BAD_REQUEST',
    'INVALID_REQUEST',
    'NOT_FOUND',
    'NOT_FOUND',
  ]);
  expect(lines.join('').includes('SYNTHETIC_PRIVATE')).toBe(false);
});

it('keeps disabled-account auth failures informational using the fixed guard code', async () => {
  const { selectRuntimeFailure } = await import('./runtime-operation');
  const failure = selectRuntimeFailure(
    new AppError('ACCOUNT_DISABLED', { message: 'SYNTHETIC_PRIVATE', statusCode: 403 }),
  );
  expect(failure.errorCode === 'ACCOUNT_DISABLED' && failure.level === 'info' && failure.httpStatus === 403).toBe(true);
});

it.each([
  [AppErrorCode.MISSING_ENV_VAR, 500],
  [AppErrorCode.RETRY_EXCEPTION, 500],
  [AppErrorCode.SCHEMA_FAILED, 500],
  [AppErrorCode.NOT_IMPLEMENTED, 501],
  [AppErrorCode.UNAUTHORIZED, 401],
  [AppErrorCode.NOT_FOUND, 404],
  [AppErrorCode.INVALID_REQUEST, 400],
  [AppErrorCode.UNKNOWN_ERROR, 500],
] as const)('selects the effective AppError status for %s, direct or in a known cause', async (code, status) => {
  const { selectRuntimeFailure } = await import('./runtime-operation');
  const { TRPCError } = await import('@trpc/server');
  const direct = new AppError(code, { message: 'SYNTHETIC_PRIVATE' });
  for (const error of [direct, new TRPCError({ code: 'INTERNAL_SERVER_ERROR', cause: direct })]) {
    const selected = selectRuntimeFailure(error);
    expect(selected.errorCode === code && selected.httpStatus === status).toBe(true);
    expect(selected.level === (status >= 500 ? 'error' : 'info')).toBe(true);
    expect(JSON.stringify(selected).includes('SYNTHETIC_PRIVATE')).toBe(false);
  }
});

it.each([
  [AppErrorCode.MISSING_ENV_VAR, 500],
  [AppErrorCode.RETRY_EXCEPTION, 500],
  [AppErrorCode.SCHEMA_FAILED, 500],
  [AppErrorCode.NOT_IMPLEMENTED, 501],
] as const)('matches the actual tRPC HTTP status and error level for AppError %s', async (code, status) => {
  const { procedure, router } = await import('../../trpc/server/trpc');
  const { fetchRequestHandler } = await import('@trpc/server/adapters/fetch');
  const { TRPCError } = await import('@trpc/server');
  const { handleTrpcRouterError } = await import('../../trpc/utils/trpc-error-handler');
  const app = router({
    failed: procedure.query(() => {
      throw new TRPCError({
        code: 'INTERNAL_SERVER_ERROR',
        cause: new AppError(code, { message: 'SYNTHETIC_PRIVATE' }),
      });
    }),
  });
  const response = await fetchRequestHandler({
    endpoint: '/api/trpc',
    req: new Request('http://localhost/api/trpc/failed'),
    router: app,
    createContext: () => context(),
    onError: (opts) => handleTrpcRouterError(opts, 'trpc'),
  });
  expect(response.status === status).toBe(true);
  expect(events().length === 1).toBe(true);
  expect(events()[0].httpStatus === response.status && events()[0].level === 50 && events()[0].errorCode === code).toBe(
    true,
  );
  expect(lines.join('').includes('SYNTHETIC_PRIVATE')).toBe(false);
});

it('honors valid explicit AppError statuses, ignores invalid ones, and keeps unknown failures internal', async () => {
  const { selectRuntimeFailure } = await import('./runtime-operation');
  const { TRPCError } = await import('@trpc/server');
  for (const status of [403, 503]) {
    const direct = new AppError(AppErrorCode.NOT_IMPLEMENTED, { statusCode: status });
    for (const error of [direct, new TRPCError({ code: 'INTERNAL_SERVER_ERROR', cause: direct })]) {
      const selected = selectRuntimeFailure(error);
      expect(selected.httpStatus === status && selected.level === (status >= 500 ? 'error' : 'info')).toBe(true);
    }
  }
  for (const statusCode of [NaN, Infinity, 399, 600, 500.5]) {
    const selected = selectRuntimeFailure(new AppError(AppErrorCode.MISSING_ENV_VAR, { statusCode }));
    expect(selected.httpStatus === 500 && selected.level === 'error').toBe(true);
  }
  for (const error of [
    new Error('SYNTHETIC_PRIVATE'),
    { code: 'SYNTHETIC_PRIVATE' },
    new AppError('SYNTHETIC_PRIVATE'),
  ]) {
    const selected = selectRuntimeFailure(error);
    expect(selected.errorCode === 'UNKNOWN_ERROR' && selected.level === 'error').toBe(true);
    expect(JSON.stringify(selected).includes('SYNTHETIC_PRIVATE')).toBe(false);
  }
});

it('keeps an HTTP failure before procedure middleware without a request path or duplicate', async () => {
  const { procedure, router } = await import('../../trpc/server/trpc');
  const { fetchRequestHandler } = await import('@trpc/server/adapters/fetch');
  const { handleTrpcRouterError } = await import('../../trpc/utils/trpc-error-handler');
  const response = await fetchRequestHandler({
    endpoint: '/api/trpc',
    router: router({ local: procedure.query(() => true) }),
    req: new Request('http://localhost/api/trpc/SYNTHETIC_PRIVATE'),
    createContext: () => context(),
    onError: (opts) => handleTrpcRouterError(opts, 'trpc'),
  });
  expect(response.status === 404).toBe(true);
  expect(events().length === 1 && events()[0].errorCode === 'NOT_FOUND' && events()[0].level === 30).toBe(true);
  expect(lines.join('').includes('SYNTHETIC_PRIVATE')).toBe(false);
});

it('serves real loopback HTTP with integrated tRPC and file helper while external network stays blocked', async () => {
  allowRuntimeLogsLoopback();
  expect(() => connect(443, 'example.invalid')).toThrow('LOCAL_TEST_NETWORK_BLOCKED');
  const { serve } = await import('@hono/node-server');
  const { trpcServer } = await import('@hono/trpc-server');
  const { procedure, router } = await import('../../trpc/server/trpc');
  const { handleTrpcRouterError } = await import('../../trpc/utils/trpc-error-handler');
  const { handleEnvelopeItemFileRequest } = await import('../../../apps/remix/server/api/files/files.helpers');
  const { DocumentStatus, DocumentDataType } = await import('@prisma/client');
  const app = new Hono<HonoEnv>()
    .get('/api/files/token/:token/download', (c) => {
      c.set('logger', sink.child({ requestPath: c.req.path, ipAddress: '192.0.2.42', userAgent: 'SYNTHETIC_UA' }));
      c.header('x-local-header', 'preserved');
      return handleEnvelopeItemFileRequest({
        title: 'Local.pdf',
        documentData: { type: DocumentDataType.S3_PATH, data: 'local', initialData: 'local' },
        version: 'signed',
        status: DocumentStatus.COMPLETED,
        isDownload: true,
        context: c,
      });
    })
    .use(
      '/api/trpc/*',
      trpcServer({
        endpoint: '/api/trpc',
        router: router({ local: procedure.query(() => 'local-ok') }),
        createContext: () => context(),
        onError: (opts) => handleTrpcRouterError(opts, 'trpc'),
      }),
    );
  const server = serve({ fetch: app.fetch, hostname: '127.0.0.1', port: 0 });
  try {
    if (!server.listening) {
      await new Promise<void>((resolve) => server.once('listening', resolve));
    }
    const address = server.address();
    if (!address || typeof address === 'string') {
      throw new Error('LOCAL_TEST_ADDRESS_MISSING');
    }
    const response = await fetch(`http://127.0.0.1:${address.port}/api/trpc/local`);
    expect(response.status === 200).toBe(true);
    expect((await response.text()).includes('local-ok')).toBe(true);
    expect(lines.length === 0).toBe(true);
    storageRead.mockRejectedValueOnce(new Error('SYNTHETIC_STORAGE_PRIVATE_MESSAGE'));
    const missing = await fetch(`http://127.0.0.1:${address.port}/api/files/token/SYNTHETIC_TOKEN/download`);
    expect(missing.status === 404 && missing.headers.get('x-local-header') === 'preserved').toBe(true);
    expect(JSON.stringify(await missing.json()) === JSON.stringify({ error: 'File not found' })).toBe(true);
    expect(lines.length === 1).toBe(true);
    expect(/SYNTHETIC|192\.0\.2\.42|requestPath|ipAddress|userAgent/.test(lines.join(''))).toBe(false);
    await expect(fetch('https://example.invalid')).rejects.toThrow('LOCAL_TEST_NETWORK_BLOCKED');
  } finally {
    if ('closeAllConnections' in server) {
      server.closeAllConnections();
    }
    await new Promise<void>((resolve, reject) => server.close((error) => (error ? reject(error) : resolve())));
  }
});

it('silences the actual fast tRPC query entry and resolver parameter logs', async () => {
  const { procedure, router } = await import('../../trpc/server/trpc');
  const app = router({
    localRead: procedure.query(({ ctx }) => {
      ctx.logger.info({ input: { email: 'synthetic@example.invalid' } });
      return 'unchanged';
    }),
  });
  const result = await app.createCaller(context()).localRead();
  expect(result).toBe('unchanged');
  expect(lines).toHaveLength(0);
});

it('retains mutations and explicitly marked queries, without changing results', async () => {
  const { procedure, router } = await import('../../trpc/server/trpc');
  const value = { local: 'unchanged' };
  const app = router({
    localWrite: procedure.mutation(() => value),
    auditedRead: procedure.meta({ runtimeHasWork: true }).query(() => value),
    idle: procedure.query(() => value),
  });
  const caller = app.createCaller(context());
  expect(await caller.localWrite()).toBe(value);
  expect(await caller.auditedRead()).toBe(value);
  await Promise.all([caller.idle(), caller.localWrite()]);
  expect(events()).toHaveLength(3);
  expect(events().every((event) => event.hasWork === true && event.success === true)).toBe(true);
});

it('retains thrown and validation failures and errors returned by next, with original errors intact', async () => {
  const { procedure, router, authenticatedProcedure } = await import('../../trpc/server/trpc');
  const failure = new Error('synthetic-private-message');
  const app = router({
    thrown: procedure.query(() => {
      throw failure;
    }),
    invalid: procedure.input(z.string()).query(() => 'unreachable'),
    unauthenticated: authenticatedProcedure.query(() => 'unreachable'),
  });
  const caller = app.createCaller(context());
  await expect(caller.thrown()).rejects.toMatchObject({ cause: failure });
  // Deliberately invalid runtime input; the test exercises validation, not a TypeScript call site.
  // @ts-expect-error numeric input must still be rejected at runtime
  await expect(caller.invalid(1)).rejects.toMatchObject({ code: 'BAD_REQUEST' });
  await expect(caller.unauthenticated()).rejects.toMatchObject({ code: 'UNAUTHORIZED' });
  expect(events()).toHaveLength(3);
  expect(events().every((event) => event.hasFailure === true)).toBe(true);
  expect(lines.join('')).not.toContain('synthetic-private-message');
});

it.each([1999.999, 2000, 2000.001])('compares the unrounded duration: %s ms', async (duration) => {
  const { procedure, router } = await import('../../trpc/server/trpc');
  let clock = 0;
  vi.spyOn(performance, 'now').mockImplementation(() => clock);
  const app = router({
    localRead: procedure.query(() => {
      clock = duration;
      return true;
    }),
  });
  expect(await app.createCaller(context()).localRead()).toBe(true);
  expect(events()).toHaveLength(duration < 2000 ? 0 : 1);
  if (duration >= 2000) {
    expect(events()[0].durationMs).toBe(duration);
  }
});

it('observes API v2 framework query/mutation types and keeps authentication metadata unchanged', async () => {
  const { authenticatedProcedure, router } = await import('../../trpc/server/trpc');
  const endpoint = authenticatedProcedure.meta({ openapi: { method: 'POST', path: '/local' } });
  const app = router({
    localRead: endpoint.query(({ ctx }) => ctx.metadata.auth),
    localWrite: endpoint.mutation(({ ctx }) => ctx.metadata.auditUser),
  });
  const caller = app.createCaller(context('apiV2'));
  // POST metadata does not turn a framework query into a mutation.
  expect(await caller.localRead()).toBe('api');
  // Authentication reserves quota even on a read; keep that work.
  expect(events()).toMatchObject([{ source: 'apiV2', type: 'query', hasWork: true }]);
  lines.splice(0);
  expect(await caller.localWrite()).toEqual({ id: null, email: null, name: 'Synthetic Local Team' });
  expect(events()).toMatchObject([{ source: 'apiV2', type: 'mutation', hasWork: true }]);
  expect(lines.join('')).not.toContain('Synthetic Local');
});

it('keeps every caught diagnostic, including late async errors, as one safe JSON line', () => {
  const operation = createRuntimeOperation({ operation: 'local.read', source: 'app', type: 'query' }, sink, () => 0);
  const logger = operation.logger.child({ email: 'synthetic@example.invalid', input: { token: 'synthetic-token' } });
  logger.info({ input: { private: 'synthetic-private' } });
  logger.error(new Error('synthetic-private\nmultiline'));
  logger.warn({ error: 'synthetic-private' });
  operation.finish(true);
  logger.error('synthetic-private-late');
  expect(events()).toHaveLength(4);
  expect(events().map((event) => event.evento)).toEqual([
    'documenso.rpc.diagnostic',
    'documenso.rpc.diagnostic',
    'documenso.rpc.completed',
    'documenso.rpc.diagnostic',
  ]);
  expect(events()[2]).toMatchObject({ success: true, hasFailure: true });
  for (const line of lines) {
    expect(line.trim().split('\n')).toHaveLength(1);
    expect(line).not.toMatch(/synthetic|email|input|token|userId|apiTokenId|ipAddress|userAgent/);
  }
});

it.each([
  ['GET', 200, true],
  ['POST', 200, true],
  ['PATCH', 200, true],
  ['DELETE', 200, true],
  ['GET', 404, true],
] as const)('API v1 contract %s status %s: preserves response and filters logs', async (method, status, retained) => {
  const { authenticatedMiddleware } = await import('../../api/v1/middleware/authenticated');
  const response = { status, body: { local: 'synthetic-private-response' } };
  const handler = authenticatedMiddleware((_args, _user, _team, { logger }) => {
    logger.info({ input: 'synthetic-private-input' });
    return Promise.resolve(response);
  });
  const result = await handler(
    { headers: { authorization: 'synthetic-local-token' } },
    {
      request: new TsRestRequest('http://localhost/api/v1/documents/private-id?email=synthetic@example.invalid', {
        method,
      }),
      responseHeaders: new Headers(),
      appRoute: { method, path: '/api/v1/documents/:id' },
    },
  );
  expect(result).toBe(response);
  expect(events()).toHaveLength(retained ? 1 : 0);
  expect(lines.join('')).not.toMatch(/synthetic|private-id|email=/);
});

it('API v1 thrown errors preserve the existing 401 and 429 responses', async () => {
  const { authenticatedMiddleware } = await import('../../api/v1/middleware/authenticated');
  for (const failure of [
    new Error('synthetic-private'),
    new AppError(AppErrorCode.TOO_MANY_REQUESTS, {
      message: 'synthetic-rate-limit',
      headers: { 'retry-after': '1' },
    }),
  ]) {
    tokenLookup.mockRejectedValueOnce(failure);
    const handler = authenticatedMiddleware(() => Promise.resolve({ status: 200, body: {} }));
    const result = await handler(
      { headers: { authorization: 'synthetic-local-token' } },
      {
        request: new TsRestRequest('http://localhost/api/v1/documents'),
        responseHeaders: new Headers(),
        appRoute: { method: 'GET', path: '/api/v1/documents' },
      },
    );
    expect(result.status).toBe(failure instanceof AppError ? 429 : 401);
    if (result.status === 429) {
      expect('headers' in result).toBe(true);
      if ('headers' in result) {
        expect(result.headers).toEqual({ 'retry-after': '1' });
      }
    }
  }
  expect(events()).toHaveLength(2);
  expect(events().every((event) => event.hasFailure === true)).toBe(true);
  expect(lines.join('')).not.toContain('synthetic');
});

it('retains adapter failures before context/middleware without serializing error/path', async () => {
  const { handleTrpcRouterError } = await import('../../trpc/utils/trpc-error-handler');
  const { TRPCError } = await import('@trpc/server');
  handleTrpcRouterError(
    {
      error: new TRPCError({ code: 'NOT_FOUND', message: 'synthetic-private' }),
      ctx: undefined,
      path: 'synthetic@example.invalid',
    },
    'apiV2',
  );
  expect(events()).toMatchObject([{ evento: 'documenso.rpc.failed', source: 'apiV2' }]);
  expect(lines.join('')).not.toContain('synthetic');
});

it.each([200, 400, 500])('observes direct API v2 download status %s, preserving bytes and headers', async (status) => {
  const { downloadRuntimeLogging } = await import('../../../apps/remix/server/api/download/runtime-logging');
  // A local Hono route exercises the same middleware without PDF/storage/service clients.
  const app = new Hono().get('/local/:id/download', downloadRuntimeLogging, (c) => {
    c.get('logger').info({ input: { id: c.req.param('id') } });
    return new Response('synthetic-local-pdf-bytes', { status, headers: { 'content-type': 'application/pdf' } });
  });
  const response = await app.request('http://localhost/local/private-id/download');
  expect(response.status).toBe(status);
  expect(response.headers.get('content-type')).toBe('application/pdf');
  expect(await response.text()).toBe('synthetic-local-pdf-bytes');
  expect(events()).toMatchObject([
    { source: 'apiV2', hasWork: true, success: status < 400, hasFailure: status >= 400 },
  ]);
  expect(lines.join('')).not.toContain('private-id');
});

it('observes API v2 through the installed OpenAPI adapter without changing the HTTP result', async () => {
  const { procedure, router } = await import('../../trpc/server/trpc');
  const { createOpenApiFetchHandler } = await import('../../trpc/utils/openapi-fetch-handler');
  const app = router({
    localRead: procedure
      .meta({ openapi: { method: 'GET', path: '/local' } })
      .input(z.object({}))
      .output(z.object({ ok: z.boolean() }))
      .query(() => ({ ok: true })),
  });
  const response = await createOpenApiFetchHandler({
    router: app,
    endpoint: '/api/v2',
    req: new Request('http://localhost/api/v2/local'),
    createContext: () => ({ ...context('apiV2'), req: new Request('http://localhost/api/v2/local') }),
  });
  expect(response.status).toBe(200);
  expect(await response.json()).toEqual({ ok: true });
  // This unauthenticated local query has no quota reservation or domain work.
  expect(lines).toHaveLength(0);
});

it('retains an exception in a direct API v2 handler without changing its error response', async () => {
  const { downloadRuntimeLogging } = await import('../../../apps/remix/server/api/download/runtime-logging');
  const app = new Hono()
    .onError(() => new Response('local-failure', { status: 500 }))
    .get('/local/download', downloadRuntimeLogging, () => {
      throw new Error('synthetic-private');
    });
  const response = await app.request('http://localhost/local/download');
  expect(response.status).toBe(500);
  expect(await response.text()).toBe('local-failure');
  expect(events()).toMatchObject([{ hasFailure: true, success: false }]);
  expect(lines.join('')).not.toContain('synthetic-private');
});
