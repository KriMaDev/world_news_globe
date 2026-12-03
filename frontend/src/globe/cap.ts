/**
 * Cuts country and lake shapes into triangles that follow their outlines exactly.
 *
 * globe.gl's own cut (three-conic-polygon-geometry) glitched along long straight borders
 * (owner's report, 3 Dec 2026: a sawtooth on the US-Canada border at 49°N, notches between
 * Egypt and Sudan and around Western Sahara). It bends long edges along great circles while
 * the data means them along lines of latitude or longitude, and it triangulates a cloud of
 * points without keeping to the outline, then keeps or drops each edge triangle by where its
 * centre falls. Here instead:
 * 1. every edge longer than the resolution gets points along its own longitude/latitude path
 *    (`densify`, the same rule the border lines use, so lines and colours meet);
 * 2. earcut cuts the outline, holes included, into triangles that cover it exactly;
 * 3. any edge still longer than the resolution is halved at its middle, again and again. An edge
 *    is halved the same way from both triangles that share it, so no gap opens between them,
 *    and small triangles keep every shape close to the globe's surface (./depth.ts).
 */

import earcut from 'earcut';
import { BufferAttribute, BufferGeometry } from 'three';

/** A point as [longitude, latitude] in degrees. */
export type LngLat = readonly [number, number];

/** Length of the path between two points along their straight longitude/latitude line, in
 * degrees of arc (longitude counted shorter towards the poles). */
export function pathLength(a: LngLat, b: LngLat): number {
  const middle = (((a[1] + b[1]) / 2) * Math.PI) / 180;
  return Math.hypot((b[0] - a[0]) * Math.cos(middle), b[1] - a[1]);
}

/** The points of a line with extra points, evenly spaced, wherever two lie further apart than
 * `step` degrees. The original points are all kept, in order. */
export function densify(line: readonly LngLat[], step: number): LngLat[] {
  const out: LngLat[] = [];
  for (let i = 0; i < line.length; i += 1) {
    const b = line[i];
    if (i > 0) {
      const a = line[i - 1];
      const parts = Math.ceil(pathLength(a, b) / step);
      for (let k = 1; k < parts; k += 1) {
        const t = k / parts;
        out.push([a[0] + (b[0] - a[0]) * t, a[1] + (b[1] - a[1]) * t]);
      }
    }
    out.push(b);
  }
  return out;
}

export interface Cap {
  /** Every point used, as [lng, lat]. */
  points: LngLat[];
  /** Three point numbers per triangle. */
  index: number[];
}

/** Triangles covering one polygon (outer ring, then holes, GeoJSON order), none with an edge
 * longer than `resolution` degrees. */
export function triangulateCap(polygon: readonly (readonly LngLat[])[], resolution: number): Cap {
  const points: LngLat[] = [];
  const holes: number[] = [];
  polygon.forEach((ring, r) => {
    // GeoJSON repeats the first point at the end; earcut wants each point once.
    const open =
      ring.length > 1 &&
      ring[0][0] === ring[ring.length - 1][0] &&
      ring[0][1] === ring[ring.length - 1][1]
        ? ring.slice(0, -1)
        : ring;
    const dense = densify([...open, open[0]], resolution).slice(0, -1);
    if (r > 0) holes.push(points.length);
    points.push(...dense);
  });
  const flat = points.flatMap(([lng, lat]) => [lng, lat]);
  const start = earcut(flat, holes, 2);

  // Halve long edges. The middle of an edge is found by its two ends, whichever triangle asks.
  const middles = new Map<string, number>();
  const middleOf = (i: number, j: number): number => {
    const key = i < j ? `${i},${j}` : `${j},${i}`;
    let m = middles.get(key);
    if (m === undefined) {
      const [a, b] = [points[i], points[j]];
      m = points.length;
      points.push([(a[0] + b[0]) / 2, (a[1] + b[1]) / 2]);
      middles.set(key, m);
    }
    return m;
  };
  const index: number[] = [];
  const stack: [number, number, number][] = [];
  for (let t = 0; t < start.length; t += 3) stack.push([start[t], start[t + 1], start[t + 2]]);
  while (stack.length > 0) {
    const tri = stack.pop() as [number, number, number];
    let longest = -1;
    let length = resolution;
    for (let e = 0; e < 3; e += 1) {
      const d = pathLength(points[tri[e]], points[tri[(e + 1) % 3]]);
      if (d > length) {
        length = d;
        longest = e;
      }
    }
    if (longest < 0) {
      index.push(...tri);
      continue;
    }
    // Split across the longest edge: a-b is halved at m; c is the corner opposite it.
    const a = tri[longest];
    const b = tri[(longest + 1) % 3];
    const c = tri[(longest + 2) % 3];
    const m = middleOf(a, b);
    stack.push([a, m, c], [m, b, c]);
  }
  return { points, index };
}

/** A point on a sphere of `radius`, the way globe.gl places it. */
function toXyz([lng, lat]: LngLat, radius: number): [number, number, number] {
  const phi = ((90 - lat) * Math.PI) / 180;
  const theta = ((90 - lng) * Math.PI) / 180;
  return [
    radius * Math.sin(phi) * Math.cos(theta),
    radius * Math.cos(phi),
    radius * Math.sin(phi) * Math.sin(theta),
  ];
}

/** The cap of one polygon as a geometry on the globe (radius 100, globe.gl's own scale), facing
 * outwards like globe.gl's. */
export function capGeometry(
  polygon: readonly (readonly LngLat[])[],
  resolution: number,
  radius = 100,
): BufferGeometry {
  const { points, index } = triangulateCap(polygon, resolution);
  const positions = new Float32Array(points.length * 3);
  points.forEach((p, i) => positions.set(toXyz(p, radius), i * 3));
  // earcut's winding, as globe.gl uses it for the top of its shapes (halving keeps it).
  const geometry = new BufferGeometry();
  geometry.setAttribute('position', new BufferAttribute(positions, 3));
  geometry.setIndex(new BufferAttribute(new Uint32Array(index), 1));
  geometry.computeBoundingSphere();
  return geometry;
}
