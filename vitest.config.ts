import { defineConfig } from 'vitest/config'
export default defineConfig({ test: { include: ['tests/**/*.test.ts'], globalSetup: 'tests/build.ts', testTimeout: process.env.CI ? 90_000 : 30_000, hookTimeout: process.env.CI ? 180_000 : 60_000, fileParallelism: true, maxWorkers: process.env.CI ? 3 : 6 } })
