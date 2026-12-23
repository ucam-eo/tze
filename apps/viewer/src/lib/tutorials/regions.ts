import { addRegion } from '../../stores/drawing';
import type { TutorialContext } from '../tutorial';

/** `[west, south, east, north]` in degrees. */
type Box = [number, number, number, number];

// Fixed places, not counts of tiles: tile size differs between datasets.

/** South Cambridge, across the River Cam. */
export const CAMBRIDGE: Box = [0.0982, 52.1405, 0.1516, 52.1708];

/** Farmland east of Cambridge with several solar farms. */
export const SOLAR_FARMS: Box = [0.2915, 52.2384, 0.4032, 52.3021];

/**
 * Load a box as a region, framing it loosely while it downloads and closely
 * once it is there.
 *
 * @param opts.padding - Pixels around the box, before and after loading.
 * @param opts.settle - Milliseconds to let the map settle before loading.
 */
export async function loadBox(
  ctx: TutorialContext, [w, s, e, n]: Box,
  { padding: [before, after], settle = 0 }: { padding: [number, number]; settle?: number },
): Promise<void> {
  ctx.map.fitBounds([[w, s], [e, n]], { padding: before, duration: 1200 });
  if (settle) await new Promise(r => setTimeout(r, settle));

  await addRegion({
    type: 'Feature',
    properties: {},
    geometry: { type: 'Polygon', coordinates: [[[w, n], [e, n], [e, s], [w, s], [w, n]]] },
  }, { skipConfirm: true });

  ctx.map.fitBounds([[w, s], [e, n]], { padding: after, duration: 1500 });
}
