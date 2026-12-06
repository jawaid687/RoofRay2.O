# RoofRay — Mistakes log (read before writing code or tests)

Every mistake that cost a re-run goes here: what went wrong, why, and the rule that prevents it.
Newest last. Keep entries short.

## Working rule
- **Write a file → test it immediately** (a unit test, or at least a run on synthetic data) before moving on. Don't stack untested files.
- Check the actual numbers, not only pass/fail: print the magnitudes once and compare them with physics (closure, ratios).

## Log

### 2026-12-07 — Test bbox straddled two z15 tiles
- **What:** `test_stages.py` used bbox 90.374–90.376 / 23.744–23.746, which crosses the z15 boundary at lat 23.74513 (tiles `15_24610_14157` / `14158`). The test expected one tile, so it failed.
- **Rule:** before choosing a synthetic bbox, print `tiles.tile_bounds_lonlat(15, x, y)` and keep the bbox *and all synthetic buildings* inside one tile.

### 2026-12-07 — "Reference" building was inside the occluder's shadow
- **What:** the lone 9 m house (the unshaded reference) sat 50 m east of a 60 m tower, so the tower shaded it in the afternoon below about 50° altitude. It was lit for only 0.91 of the patches, worse than the "shaded" house.
- **Rule:** an unshaded reference must sit farther than `h_occluder / tan(10°)` (about 5.7·h) from any taller building, or in a direction where the sun never stands.

### 2026-12-07 — Mixing pandas Series of different length/index in pvlib calls
- **What:** passing `pd.Series` (8760, hour index) and `pd.DatetimeIndex`-derived Series into `pvlib.irradiance.perez` broadcast against a 17,520-long series → `ValueError: operands could not be broadcast`.
- **Rule:** convert everything to `np.ndarray` (`.to_numpy()`, `np.asarray`) before calling pvlib in engine/test code. Handle `nan` airmass with `np.nan_to_num` on the components.
