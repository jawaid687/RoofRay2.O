/**
 * Web Mercator XYZ tile keys (`z_x_y`, CLAUDE.md "Tile key") → lon/lat bounds. Same math as the pipeline's
 * `roofray/tiles.py` `tile_bounds_lonlat`; the heatmap PNGs cover exactly these bounds (web_export.md).
 */
import type { BBox } from "../data/source";

export function parseTileKey(key: string): [number, number, number] {
  const parts = key.split("_").map(Number);
  if (parts.length !== 3 || parts.some((v) => !Number.isInteger(v)))
    throw new Error(`bad tile key '${key}'`);
  return parts as [number, number, number];
}

/** [lon_min, lat_min, lon_max, lat_max] of tile z/x/y. */
export function tileBounds(z: number, x: number, y: number): BBox {
  const n = 2 ** z;
  const latOf = (yy: number) =>
    (Math.atan(Math.sinh(Math.PI * (1 - (2 * yy) / n))) * 180) / Math.PI;
  return [
    (x / n) * 360 - 180,
    latOf(y + 1),
    ((x + 1) / n) * 360 - 180,
    latOf(y),
  ];
}

export function tileKeyBounds(key: string): BBox {
  return tileBounds(...parseTileKey(key));
}
