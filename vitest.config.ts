import { defineConfig } from 'vitest/config'
export default defineConfig({ test: { include: ['tests/**/*.test.ts'], globalSetup: 'tests/build.ts', testTimeout: 30_000, hookTimeout: 60_000, fileParallelism: true, maxWorkers: process.env.CI ? 3 : 6 } })
