import { describe, expect, it } from 'vitest';
import countriesText from '../../public/geo/countries.json?raw';
import lakesText from '../../public/geo/lakes.json?raw';
import { densify, pathLength, triangulateCap, type LngLat } from './cap';
import { CAP_RESOLUTION } from './depth';

interface Shape {
  name: string;
  polygons: LngLat[][][];
}

const countries = JSON.parse(countriesText) as Shape[];
const lakes = JSON.parse(lakesText) as Shape[];

/** Area of a ring on the plain longitude/latitude grid (positive, square degrees). */
function ringArea(ring: readonly LngLat[]): number {
  let sum = 0;
  for (let i = 0; i < ring.length; i += 1) {
    const [a, b] = [ring[i], ring[(i + 1) % ring.length]];
    sum += a[0] * b[1] - b[0] * a[1];
  }
  return Math.abs(sum) / 2;
}

function check(polygon: LngLat[][]) {
  const { points, index } = triangulateCap(polygon, CAP_RESOLUTION);
  const outline = polygon.reduce((sum, ring, r) => sum + (r === 0 ? 1 : -1) * ringArea(ring), 0);
  let covered = 0;
  let longest = 0;
  const edges = new Map<string, number>();
  for (let t = 0; t < index.length; t += 3) {
    const tri = [index[t], index[t + 1], index[t + 2]];
    covered += ringArea(tri.map((i) => points[i]));
    for (let e = 0; e < 3; e += 1) {
      const [i, j] = [tri[e], tri[(e + 1) % 3]];
      longest = Math.max(longest, pathLength(points[i], points[j]));
      const key = i < j ? `${i},${j}` : `${j},${i}`;
      edges.set(key, (edges.get(key) ?? 0) + 1);
    }
  }
  // Every other edge is shared by exactly two triangles; an edge used once lies on the outline
  // (earcut steps over points that sit exactly on a straight run, so it may span several).
  const segments = polygon.flatMap((ring) => ring.slice(1).map((b, k) => [ring[k], b] as const));
  const onOutline = (p: LngLat): boolean =>
    segments.some(([a, b]) => {
      const [dx, dy] = [b[0] - a[0], b[1] - a[1]];
      const cross = (p[0] - a[0]) * dy - (p[1] - a[1]) * dx;
      const along = (p[0] - a[0]) * dx + (p[1] - a[1]) * dy;
      const length2 = dx * dx + dy * dy;
      return (
        Math.abs(cross) <= 1e-9 * Math.sqrt(length2) && along >= -1e-12 && along <= length2 + 1e-12
      );
    });
  let strays = 0;
  for (const [key, uses] of edges) {
    if (uses === 2) continue;
    const [i, j] = key.split(',').map(Number);
    const middle: LngLat = [(points[i][0] + points[j][0]) / 2, (points[i][1] + points[j][1]) / 2];
    if (uses !== 1 || !onOutline(points[i]) || !onOutline(points[j]) || !onOutline(middle)) {
      strays += 1;
    }
  }
  return { outline, covered, longest, strays, points };
}

describe('triangulateCap', () => {
  it('covers every country and lake exactly, with no gap, overlap or long edge', () => {
    const wrong: string[] = [];
    for (const shape of [...countries, ...lakes]) {
      for (const polygon of shape.polygons) {
        const { outline, covered, longest, strays } = check(polygon);
        if (Math.abs(covered - outline) > Math.max(1e-6, outline * 1e-6)) {
          wrong.push(`${shape.name}: covers ${covered} of ${outline}`);
        }
        if (longest > CAP_RESOLUTION + 1e-9) wrong.push(`${shape.name}: edge of ${longest}°`);
        if (strays > 0) wrong.push(`${shape.name}: ${strays} unmatched edges`);
      }
    }
    expect(wrong).toEqual([]);
  }, 120_000);

  it('keeps the US colour on its side of the straight 49°N border (owner, 3 Dec 2026)', () => {
    const us = countries.find((c) => c.name === 'United States of America');
    expect(us).toBeDefined();
    const mainland = us!.polygons.find((p) =>
      p[0].some(([lng, lat]) => lng === -95.16 && lat > 48),
    );
    const { points } = check(mainland!);
    const west = points.filter(([lng]) => lng > -122 && lng < -96);
    expect(west.length).toBeGreaterThan(0);
    expect(Math.max(...west.map(([, lat]) => lat))).toBeLessThanOrEqual(49);
  });
});

describe('densify', () => {
  it('cuts long runs into even pieces along their own path and keeps every point', () => {
    const line: LngLat[] = [
      [-122.69, 48.99],
      [-95.16, 48.99],
      [-95.1, 49.2],
    ];
    const dense = densify(line, CAP_RESOLUTION);
    for (const p of line) expect(dense).toContainEqual(p);
    for (const [, lat] of dense.slice(0, -1)) expect(lat).toBe(48.99);
    for (let i = 1; i < dense.length; i += 1) {
      expect(pathLength(dense[i - 1], dense[i])).toBeLessThanOrEqual(CAP_RESOLUTION);
    }
    expect(dense.length).toBeGreaterThan(line.length + 10);
  });

  it('leaves short lines as they are', () => {
    const line: LngLat[] = [
      [10, 10],
      [10.5, 10.2],
    ];
    expect(densify(line, CAP_RESOLUTION)).toEqual(line);
  });
});
