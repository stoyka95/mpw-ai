import { defineConfig } from 'vitest/config';

// Integration tests need Docker (e.g. GreenMail); they skip themselves when Docker is missing.
export default defineConfig({
  test: {
    environment: 'node',
    include: ['test-integration/**/*.test.ts'],
    passWithNoTests: true,
  },
});
