import { type Logger, pino } from 'pino';

// Request summaries must stay JSON even when the general logger uses pino-pretty.
export const runtimeOperationLogger = pino({ base: undefined });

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
      logMethod(_args, _method, level) {
        if (level >= 40) {
          hasFailure = true;
          const event = { evento: 'documenso.rpc.diagnostic', ...attributes };
          if (level >= 50) {
            sink.error(event);
          } else {
            sink.warn(event);
          }
        }
      },
    },
  });

  return {
    logger,
    finish(success: boolean) {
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
        sink.error(event);
      } else {
        sink.info(event);
      }
    },
  };
};
