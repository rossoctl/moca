import { defineConfig } from 'vitest/config';

export default defineConfig({
  test: {
    include: ['test/**/*.test.ts'],
    // The call-count assertions rely on mocks cleared between tests; vitest's default, held here.
    clearMocks: true,
  },
});
