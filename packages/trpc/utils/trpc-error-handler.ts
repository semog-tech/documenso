import { runtimeOperationLogger } from '@documenso/lib/utils/runtime-operation';
import type { ErrorHandlerOptions } from '@trpc/server/unstable-core-do-not-import';

import type { TrpcContext } from '../server/context';

// Also covers adapter failures before procedure middleware (invalid input,
// missing routes/context). Never serialize its error, path or request context.
export const handleTrpcRouterError = (
  _opts: Pick<ErrorHandlerOptions<TrpcContext>, 'error' | 'path' | 'ctx'>,
  source: 'trpc' | 'apiV1' | 'apiV2',
) => {
  runtimeOperationLogger.error({ evento: 'documenso.rpc.adapter_failure', source });
};
