import { describe, expect, it, vi } from 'vitest';
import countriesText from '../../public/geo/countries.json?raw';
import { CAP_RESOLUTION, nearPlane } from './depth';

/** Country shapes sit this far above the globe (globe.ts COUNTRY_ALTITUDE, in globe radii). */
const COUNTRY_LIFT = 0.0035;
/** The least clearance any country triangle may keep above the surface, in scene units (of 0.35). */
const MIN_CLEARANCE = 0.15;

interface Country {
  name: string;
  polygons: number[][][][];
}

/** The lowest point of each triangle globe.gl makes for a country, above the globe surface. */
async function lowestPoints(): Promise<{ name: string; clearance: number }[]> {
  // The library looks for a global THREE on `window` first; the test runs in Node.
  vi.stubGlobal('window', {});
  const { default: ConicPolygonGeometry } = await import('three-conic-polygon-geometry');
  const countries = JSON.parse(countriesText) as Country[];
  const samples = [
    [1 / 3, 1 / 3],
    [0.5, 0.5],
    [0.5, 0],
    [0, 0.5],
  ];
  return countries.map(({ name, polygons }) => {
    let lowest = Infinity;
    for (const polygon of polygons) {
      const geometry = new ConicPolygonGeometry(
        polygon,
        0,
        100,
        false,
        true,
        false,
        CAP_RESOLUTION,
      );
      const p = geometry.attributes.position.array;
      const index = geometry.index?.array;
      const count = index ? index.length : p.length / 3;
      const at = (t: number) => (index ? index[t] : t) * 3;
      for (let t = 0; t < count; t += 3) {
        const [a, b, c] = [at(t), at(t + 1), at(t + 2)];
        for (const [u, w] of samples) {
          const point = [0, 1, 2].map(
            (k) => p[a + k] + (p[b + k] - p[a + k]) * u + (p[c + k] - p[a + k]) * w,
          );
          lowest = Math.min(lowest, Math.hypot(...point) * (1 + COUNTRY_LIFT) - 100);
        }
      }
      geometry.dispose();
    }
    return { name, clearance: lowest };
  });
}

describe('map shapes stay above the globe', () => {
  it('no country sags into the globe surface, however large (Russia, Sudan, Somalia)', async () => {
    const low = (await lowestPoints()).filter((c) => c.clearance < MIN_CLEARANCE);
    expect(low).toEqual([]);
  }, 60_000);
});

describe('nearPlane', () => {
  it('moves out with the camera, so depth stays precise far away', () => {
    expect(nearPlane(7)).toBeCloseTo(35);
    expect(nearPlane(2.5)).toBeCloseTo(12.5);
  });

  it('never comes closer than globe.gl needs, and stays inside the view close up', () => {
    expect(nearPlane(0)).toBe(0.05);
    // At the closest zoom (0.15 radii = 15 units above the ground) the surface is far beyond it.
    expect(nearPlane(0.15)).toBeLessThan(15 * 0.1);
  });
});
