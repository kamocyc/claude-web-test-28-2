import { defineConfig } from 'vitest/config';

/** The coverage benchmark runs five full towns; it is not part of `npm test`. */
export default defineConfig({
  test: {
    environment: 'node',
    include: ['bench/**/*.bench.ts'],
    testTimeout: 1_800_000,
  },
});
