import { defineConfig } from 'vitest/config';
import path from 'node:path';

const r = (p: string) => path.resolve(__dirname, p);

export default defineConfig({
  resolve: {
    alias: {
      '@core': r('src/core'),
      '@evidence': r('src/evidence'),
      '@receiver': r('src/receiver'),
      '@sender': r('src/sender'),
      '@app': r('src/app'),
      '@bench': r('src/bench')
    }
  },
  test: {
    globals: true,
    projects: [
      {
        extends: true,
        test: {
          name: 'unit',
          environment: 'node',
          include: ['tests/unit/**/*.spec.ts'],
          exclude: ['tests/golden/**', 'tests/bench/**', 'tests/unit/**/*.dom.spec.ts']
        }
      },
      {
        extends: true,
        test: {
          name: 'golden',
          environment: 'node',
          include: ['tests/golden/**/*.spec.ts'],
          exclude: ['tests/bench/**']
        }
      },
      {
        extends: true,
        test: {
          name: 'jsdom',
          environment: 'jsdom',
          include: ['tests/unit/**/*.dom.spec.{ts,tsx}'],
          exclude: ['tests/golden/**', 'tests/bench/**']
        }
      },
      {
        extends: true,
        test: {
          name: 'bench',
          environment: 'node',
          include: ['tests/bench/**/*.spec.ts']
        }
      }
    ]
  }
});