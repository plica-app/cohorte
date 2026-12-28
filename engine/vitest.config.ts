import { defineConfig } from 'vitest/config';

// The tests drive real git repositories: vitest's 5 s is short for the longest ones on a busy machine, and Windows starts
// a process several times slower.
const slow = process.platform === 'win32' ? { testTimeout: 60000, hookTimeout: 60000 } : { testTimeout: 20000 };

export default defineConfig({ esbuild: { jsx: 'automatic' }, test: { ...slow, environment: 'node', include: ['src/**/*.test.ts', 'tui/**/*.test.{ts,tsx}'] } });
