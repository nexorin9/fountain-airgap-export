import { describe, it, expect } from 'vitest';

describe('T2 scaffolding (placeholder)', () => {
  it('runs as a smoke test for vitest project wiring', () => {
    expect(1 + 1).toBe(2);
  });

  it('confirms a placeholder FNV-1a-style hash returns an unsigned 32-bit integer (T3 will replace with reference-migrated fnv1a)', () => {
    // placeholder to confirm the vitest project wiring — T3 imports the real FNV-1a from the migrated protocol module.
    const placeholderHash = (bytes: Uint8Array): number => {
      let h = 0x811c9dc5;
      for (const b of bytes) {
        h ^= b;
        h = (h * 0x01000193) >>> 0;
      }
      return h >>> 0;
    };
    const empty = placeholderHash(new Uint8Array());
    expect(empty).toBe(0x811c9dc5);
    const oneByte = placeholderHash(new Uint8Array([0]));
    expect(oneByte).toBeGreaterThanOrEqual(0);
    expect(oneByte).toBeLessThanOrEqual(0xffffffff);
    expect(placeholderHash(new TextEncoder().encode('fountain-airgap-export'))).toBeTypeOf('number');
  });

  it('confirms splitmix32 deterministic across runs (golden seed)', () => {
    const splitmix32 = (seed: number) => {
      let s = seed >>> 0;
      return () => {
        s = (s + 0x9e3779b9) >>> 0;
        let z = s;
        z = Math.imul(z ^ (z >>> 16), 0x85ebca6b) >>> 0;
        z = Math.imul(z ^ (z >>> 13), 0xc2b2ae35) >>> 0;
        return (z ^ (z >>> 16)) >>> 0;
      };
    };
    const a = splitmix32(42);
    const b = splitmix32(42);
    expect(a()).toBe(b());
    expect(a()).toBe(b());
    expect(a()).toBe(b());
  });
});
