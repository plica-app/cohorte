import { defineConfig } from 'vitest/config';

// Windows starts a process several times slower, and the tests drive real git repositories.
const slow = process.platform === 'win32' ? { testTimeout: 60000, hookTimeout: 60000 } : {};

export default defineConfig({ esbuild: { jsx: 'automatic' }, test: { ...slow, environment: 'node', include: ['src/**/*.test.ts', 'tui/**/*.test.{ts,tsx}'] } });
