import { defineConfig } from 'vitest/config'

export default defineConfig({
  test: {
    // dist-package/ is a generated npm package snapshot that contains AGI skill
    // sources (and their own tests); never treat it as part of this test suite.
    exclude: ['**/node_modules/**', '**/dist/**', '**/dist-package/**'],
  },
})
