import { TRPCError } from '@trpc/server';
import { TRPC_ERROR_CODES_BY_KEY } from '@trpc/server/rpc';
import pino, { type DestinationStream, type Logger } from 'pino';

import { AppError, AppErrorCode, genericErrorCodeToTrpcErrorCodeMap } from '../errors/app-error';
import { env } from './env';

// Request summaries must stay JSON even when the general logger uses pino-pretty.
export const createRuntimeOperationLogger = (filePath?: string, stdout: DestinationStream = process.stdout) => {
  const file = filePath ? pino.destination({ dest: filePath, mkdir: true, sync: true }) : undefined;
  return {
    logger: pino({ base: undefined }, file ? pino.multistream([{ stream: stdout }, { stream: file }]) : stdout),
    close: () =>
      file
        ? new Promise<void>((resolve, reject) => {
            file.once('close', resolve);
            file.once('error', reject);
            file.end();
          })
        : Promise.resolve(),
  };
};

export const runtimeOperationLogger = createRuntimeOperationLogger(env('NEXT_PRIVATE_LOGGER_FILE_PATH')).logger;

const reportedFailures = new WeakSet<object>();
export const consumeRuntimeFailure = (error: object) => reportedFailures.delete(error);

type RuntimeFailure = { errorCode: string; httpStatus?: number; level: 'info' | 'warn' | 'error' };
// ACCOUNT_DISABLED is the fixed AppError code used by the account auth guard.
const appCodes = new Set<string>([...Object.values(AppErrorCode), 'ACCOUNT_DISABLED']);

export const selectRuntimeFailure = (error: unknown, status?: number): RuntimeFailure => {
  const httpStatus =
    typeof status === 'number' && Number.isInteger(status) && status >= 400 && status <= 599 ? status : undefined;
  if (error instanceof AppError) {
    const errorCode = appCodes.has(error.code) ? error.code : 'UNKNOWN_ERROR';
    const appStatus = error.statusCode;
    // Match the errorFormatter's mapping for known codes; never copy an error payload.
    const mappedStatus = appCodes.has(error.code) ? genericErrorCodeToTrpcErrorCodeMap[error.code]?.status : undefined;
    const safeStatus =
      typeof appStatus === 'number' && Number.isInteger(appStatus) && appStatus >= 400 && appStatus <= 599
        ? appStatus
        : (mappedStatus ?? httpStatus ?? 400);
    return {
      errorCode,
      httpStatus: safeStatus,
      level: errorCode === 'UNKNOWN_ERROR' || (safeStatus !== undefined && safeStatus >= 500) ? 'error' : 'info',
    };
  }
  if (error instanceof TRPCError) {
    // Only inspect a known AppError cause, never arbitrary cause trees/objects.
    if (error.cause instanceof AppError) {
      return selectRuntimeFailure(error.cause, httpStatus);
    }
    const errorCode = Object.hasOwn(TRPC_ERROR_CODES_BY_KEY, error.code) ? error.code : 'INTERNAL_SERVER_ERROR';
    return { errorCode, httpStatus, level: TRPC_ERROR_CODES_BY_KEY[errorCode] === -32603 ? 'error' : 'info' };
  }
  return {
    errorCode: httpStatus ? 'HTTP_ERROR' : 'UNKNOWN_ERROR',
    httpStatus,
    level: httpStatus && httpStatus < 500 ? 'info' : 'error',
  };
};

const diagnosticFailure = (args: unknown[]) => {
  for (const argument of args) {
    if (argument instanceof Error) {
      return selectRuntimeFailure(argument);
    }
    if (argument && typeof argument === 'object') {
      for (const key of ['error', 'err']) {
        const value = Object.getOwnPropertyDescriptor(argument, key)?.value;
        if (value instanceof Error) {
          return selectRuntimeFailure(value);
        }
      }
    }
  }
  return undefined;
};

type RuntimeOperationOptions = {
  // Registered procedure name or contract path, never a URL from the request.
  operation: string;
  source: 'app' | 'apiV1' | 'apiV2';
  type: 'query' | 'mutation' | 'subscription';
  hasWork?: boolean;
};

export const createRuntimeOperation = (
  options: RuntimeOperationOptions,
  sink: Pick<Logger, 'info' | 'warn' | 'error'> = runtimeOperationLogger,
  now: () => number = () => performance.now(),
) => {
  const started = now();
  let hasFailure = false;
  let diagnostic: RuntimeFailure | undefined;
  const attributes = {
    operation: options.operation,
    source: options.source,
    type: options.type,
    hasWork: options.type === 'mutation' || options.hasWork === true,
  };

  // Legacy resolver logs contain inputs and error objects. Never forward their
  // arguments or child bindings; keep each warning/error as a safe event instead.
  const logger = pino({
    level: 'trace',
    hooks: {
      logMethod(args, _method, level) {
        if (level >= 40) {
          hasFailure = true;
          const failure: RuntimeFailure = diagnosticFailure(args) ?? {
            errorCode: 'UNKNOWN_ERROR',
            level: level >= 50 ? 'error' : 'warn',
          };
          if (!diagnostic || failure.level === 'error') {
            diagnostic = failure;
          }
          sink[failure.level]({
            evento: 'documenso.rpc.diagnostic',
            ...attributes,
            errorCode: failure.errorCode,
            httpStatus: failure.httpStatus,
          });
        }
      },
    },
  });

  return {
    logger,
    finish(success: boolean, error?: unknown, httpStatus?: number) {
      const durationMs = now() - started;
      const failed = !success || hasFailure;
      if (!attributes.hasWork && !failed && durationMs < 2000) {
        return;
      }

      const event = {
        evento: 'documenso.rpc.completed',
        ...attributes,
        success,
        hasFailure: failed,
        durationMs,
      };
      if (failed) {
        const failure = !success ? selectRuntimeFailure(error, httpStatus) : diagnostic;
        const selected = failure ?? selectRuntimeFailure(undefined);
        sink[selected.level]({ ...event, errorCode: selected.errorCode, httpStatus: selected.httpStatus });
        if (error instanceof Error) {
          reportedFailures.add(error);
        }
      } else {
        sink.info(event);
      }
    },
  };
};
