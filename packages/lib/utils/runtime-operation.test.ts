import { get } from 'node:http';
import { connect } from 'node:net';
import { Writable } from 'node:stream';
import { connect as connectTls } from 'node:tls';
import { TsRestRequest } from '@ts-rest/serverless';
import { Hono } from 'hono';
import { pino } from 'pino';
import { afterAll, beforeEach, expect, it, vi } from 'vitest';
import { z } from 'zod';
import { AppError, AppErrorCode } from '../errors/app-error';
import { createRuntimeOperation, runtimeOperationLogger } from './runtime-operation';

const { tokenLookup } = vi.hoisted(() => ({ tokenLookup: vi.fn() }));
vi.mock('@documenso/lib/server-only/public-api/get-api-token-by-token', () => ({
  getApiTokenByToken: tokenLookup,
}));
vi.mock('@documenso/prisma', () => ({ prisma: {} }));
vi.mock('@prisma/client', () => ({ Role: { ADMIN: 'ADMIN' } }));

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

it('blocks TCP, TLS, HTTP and fetch before application service modules load', async () => {
  expect(() => connect(443, 'example.invalid')).toThrow('LOCAL_TEST_NETWORK_BLOCKED');
  expect(() => connectTls(443, 'example.invalid')).toThrow('LOCAL_TEST_NETWORK_BLOCKED');
  expect(() => get('http://example.invalid')).toThrow('LOCAL_TEST_NETWORK_BLOCKED');
  await expect(fetch('https://example.invalid')).rejects.toThrow('LOCAL_TEST_NETWORK_BLOCKED');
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
      expect(result.headers).toEqual({ 'retry-after': '1' });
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
  expect(events()).toMatchObject([{ evento: 'documenso.rpc.adapter_failure', source: 'apiV2' }]);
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

import { restoreRuntimeLogsNetwork } from '../../../scripts/runtime-logs-network-block';
