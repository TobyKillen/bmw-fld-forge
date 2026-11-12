import { defineConfig } from 'vitest/config';
import path from 'node:path';
export default defineConfig({
  test: {
    include: [
      'packages/**/*.test.ts',
      'apps/**/*.test.ts',
      'scripts/**/*.test.ts',
    ],
    environment: 'node',
  },
  resolve: {
    alias: {
      '@fdl-forge/shared': path.resolve('packages/shared/src/index.ts'),
      '@fdl-forge/vehicle': path.resolve('packages/vehicle/src/index.ts'),
      '@fdl-forge/coding': path.resolve('packages/coding/src/index.ts'),
      '@fdl-forge/definitions': path.resolve(
        'packages/definitions/src/index.ts',
      ),
      '@fdl-forge/backups': path.resolve('packages/backups/src/index.ts'),
    },
  },
});
