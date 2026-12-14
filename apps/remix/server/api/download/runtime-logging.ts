import { createRuntimeOperation } from '@documenso/lib/utils/runtime-operation';
import type { MiddlewareHandler } from 'hono';

import type { HonoEnv } from '../../router';

// These API v2 routes bypass tRPC: they generate PDFs or transfer file bytes.
export const downloadRuntimeLogging: MiddlewareHandler<HonoEnv> = async (c, next) => {
  const operation = createRuntimeOperation({
    operation: 'apiV2.download',
    source: 'apiV2',
    type: 'query',
    hasWork: true,
  });
  c.set('logger', operation.logger);
  let success = false;
  try {
    await next();
    success = c.res.status < 400 && !c.error;
  } finally {
    operation.finish(success, c.error, c.res.status);
  }
};
