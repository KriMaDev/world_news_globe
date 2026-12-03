/**
 * Keeps the flat map shapes (countries, lakes) clear of the globe surface they lie on.
 *
 * Two things made them glitch on the Geography map (owner's report, 3 Dec 2026: dark slivers
 * and flicker over Russia, Sudan and Somalia):
 * - globe.gl splits each country into triangles about 5° across by default. A flat triangle
 *   that wide sags in the middle, and on Russia, Somalia and Greenland it sank below the globe,
 *   which then showed through. `CAP_RESOLUTION` makes them smaller; a unit test checks that no
 *   country's shape dips below the surface (tests/globe-shapes.test.ts).
 * - globe.gl fixes the camera's near plane at 0.05. Depth precision falls with distance over
 *   near, so from far out one depth step was about 0.6 units, more than the 0.35 between the
 *   countries and the globe: they flickered. `nearPlane` moves the near plane out with the
 *   camera, which keeps that step far below the gap at every zoom.
 */

/** The globe's radius in scene units (globe.gl's GLOBE_RADIUS). */
const GLOBE_RADIUS = 100;
/** globe.gl's own near plane, the closest it ever needs. */
const MIN_NEAR = 0.05;
/** Near plane as a share of the camera's height above the surface. */
const NEAR_SHARE = 0.05;

/** Angular size (degrees) of the triangles globe.gl cuts country and lake shapes into. */
export const CAP_RESOLUTION = 1.5;

/** Near plane for a camera `altitude` globe radii above the surface. */
export function nearPlane(altitude: number): number {
  return Math.max(MIN_NEAR, altitude * GLOBE_RADIUS * NEAR_SHARE);
}
