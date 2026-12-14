import {
  consumeRuntimeFailure,
  runtimeOperationLogger,
  selectRuntimeFailure,
} from '@documenso/lib/utils/runtime-operation';
import type { ErrorHandlerOptions } from '@trpc/server/unstable-core-do-not-import';

import type { TrpcContext } from '../server/context';

// Also covers adapter failures before procedure middleware (invalid input,
// missing routes/context). Never serialize its error, path or request context.
export const handleTrpcRouterError = (
  { error }: Pick<ErrorHandlerOptions<TrpcContext>, 'error' | 'path' | 'ctx'>,
  source: 'trpc' | 'apiV1' | 'apiV2',
) => {
  if (consumeRuntimeFailure(error)) {
    return;
  }
  const failure = selectRuntimeFailure(error);
  runtimeOperationLogger[failure.level]({
    evento: 'documenso.rpc.failed',
    source,
    errorCode: failure.errorCode,
    httpStatus: failure.httpStatus,
  });
};
