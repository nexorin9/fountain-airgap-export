import { defineWorkspace } from 'vitest/config';

export default defineWorkspace([
  {
    extends: './vitest.config.ts',
    test: {
      name: 'unit',
      include: ['tests/unit/**/*.spec.ts'],
      exclude: ['tests/golden/**', 'tests/bench/**', 'tests/unit/**/*.dom.spec.ts']
    }
  },
  {
    extends: './vitest.config.ts',
    test: {
      name: 'golden',
      include: ['tests/golden/**/*.spec.ts'],
      exclude: ['tests/bench/**']
    }
  },
  {
    extends: './vitest.config.ts',
    test: {
      name: 'jsdom',
      environment: 'jsdom',
      include: ['tests/unit/**/*.dom.spec.{ts,tsx}'],
      exclude: ['tests/golden/**', 'tests/bench/**']
    }
  },
  {
    extends: './vitest.config.ts',
    test: {
      name: 'bench',
      include: ['tests/bench/**/*.spec.ts']
    }
  }
]);