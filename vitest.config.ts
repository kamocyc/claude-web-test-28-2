import { defineConfig } from 'vitest/config';

export default defineConfig({
  test: {
    environment: 'node',
    include: ['tests/**/*.test.ts'],
    // The coverage benchmark lives in bench/ and is run explicitly.
    testTimeout: 180_000,
  },
});
