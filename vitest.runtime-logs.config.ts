import macrosPlugin from 'vite-plugin-babel-macros';
import { defineConfig } from 'vitest/config';

export default defineConfig({
  plugins: [macrosPlugin()],
  test: {
    include: ['packages/lib/utils/runtime-operation.test.ts'],
    maxWorkers: 1,
  },
});
