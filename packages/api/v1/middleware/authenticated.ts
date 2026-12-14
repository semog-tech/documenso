import { AppError, AppErrorCode } from '@documenso/lib/errors/app-error';
import { getApiTokenByToken } from '@documenso/lib/server-only/public-api/get-api-token-by-token';
import type { ApiRequestMetadata } from '@documenso/lib/universal/extract-request-metadata';
import { extractRequestMetadata } from '@documenso/lib/universal/extract-request-metadata';
import { createRuntimeOperation } from '@documenso/lib/utils/runtime-operation';
import type { Team, User } from '@prisma/client';
import type { AppRoute } from '@ts-rest/core';
import type { TsRestRequest } from '@ts-rest/serverless';
import type { Logger } from 'pino';

type B = {
  request: TsRestRequest;
  responseHeaders: Headers;
  appRoute: Pick<AppRoute, 'method' | 'path'>;
};

export const authenticatedMiddleware = <
  T extends {
    headers: {
      authorization: string;
    };
  },
  R extends {
    status: number;
    body: unknown;
  },
>(
  handler: (
    args: T & { req: TsRestRequest },
    user: Pick<User, 'id' | 'email' | 'name' | 'disabled'>,
    team: Team,
    options: { metadata: ApiRequestMetadata; logger: Logger },
  ) => Promise<R>,
) => {
  return async (args: T, { request, appRoute }: B) => {
    // The v1 contract uses GET for reads and POST/PATCH/DELETE for writes.
    // Do not log request.url: it contains business IDs and query parameters.
    const operation = createRuntimeOperation({
      source: 'apiV1',
      operation: appRoute.path,
      type: appRoute.method === 'GET' ? 'query' : 'mutation',
      // Authentication reserves monthly API quota even for GET requests.
      hasWork: true,
    });
    let success = false;
    let failure: unknown;
    let status: number | undefined;
    const requestMetadata = extractRequestMetadata(request);
    const apiLogger = operation.logger;

    try {
      const { authorization } = args.headers;

      // Support for both "Authorization: Bearer api_xxx" and "Authorization: api_xxx"
      const [token] = (authorization || '').split('Bearer ').filter((s) => s.length > 0);

      if (!token) {
        throw new AppError(AppErrorCode.UNAUTHORIZED, {
          message: 'API token was not provided',
        });
      }

      const apiToken = await getApiTokenByToken({ token });

      if (apiToken.user.disabled) {
        throw new AppError(AppErrorCode.UNAUTHORIZED, {
          message: 'User is disabled',
        });
      }

      const metadata: ApiRequestMetadata = {
        requestMetadata,
        source: 'apiV1',
        auth: 'api',
        auditUser: {
          id: apiToken.team ? null : apiToken.user.id,
          email: apiToken.team ? null : apiToken.user.email,
          name: apiToken.team?.name ?? apiToken.user.name,
        },
      };

      const result = await handler(
        {
          ...args,
          req: request,
        },
        apiToken.user,
        apiToken.team,
        { metadata, logger: apiLogger },
      );
      success = result.status < 400;
      status = result.status;
      return result;
    } catch (err) {
      failure = err;
      let message = 'Unauthorized';

      if (err instanceof AppError) {
        if (err.code === AppErrorCode.TOO_MANY_REQUESTS) {
          return {
            status: 429,
            body: { message: err.message },
            headers: err.headers,
          } as const;
        }

        message = err.message;
      }

      return {
        status: 401,
        body: {
          message,
        },
      } as const;
    } finally {
      operation.finish(success, failure, status);
    }
  };
};
