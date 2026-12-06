# RoofRay — ML Roadmap: imagery → 2.5D height tiles

Next phase after the hackathon. Goal: given drone shots (or similar imagery) of an area, produce the **height tile** that the shade engine already consumes (`shared/schemas/height_tile.md`: 1 m COG, EPSG:32646, height above ground, confidence, source tag). Nothing downstream changes.

## Why

- Open Buildings 2.5D heights have meter-level error and no rooftop detail.
- LOD1 misses what matters most on Dhaka roofs: water tanks, stair rooms (*chilekotha*), parapets, trees, sloped tin roofs.
- A drone survey of a neighbourhood is cheap compared to LiDAR, which Bangladesh largely lacks.

## Output contract

| Layer | dtype | Meaning |
|---|---|---|
| `height` | float32 | metres above local ground (nDSM) |
| `conf` | uint8 | model confidence 0–255 |
| `roof_mask` | uint8 | 1 = roof surface eligible for panels |
| `class` (optional) | uint8 | ground / roof / obstruction (tank, stair room) / vegetation |
| tag `source` | string | e.g. `odm_dsm_v1`, `ml_mono_v2` |

Engine change needed: roof cells come from `roof_mask` instead of building-id footprints; vegetation class feeds the canopy transmittance path. Everything else is the same.

## Approaches (in order of effort)

### A. Photogrammetry baseline (no learning)
Drone images → OpenDroneMap / COLMAP → dense point cloud → DSM → ground filtering (CSF / progressive morphological) → DTM → `nDSM = DSM − DTM` → resample to 1 m → height tile.
- Strong, geometric, accurate with good overlap (≥ 75/65 %) and some GCPs.
- This is also the **label generator** for the learned models.

### B. Learned refinement of photogrammetry
Segmentation network on the orthophoto (+ DSM channel) → `roof_mask` and `class` (obstruction, vegetation); plane fitting (RANSAC) per roof segment → LOD2 roof planes, clean edges, fill DSM holes.

### C. Monocular / few-view height from imagery (the "model" goal)
Encoder–decoder (U-Net / DPT-style) regressing nDSM from a single orthophoto or satellite image; or fine-tune a pretrained depth foundation model and calibrate to metric height. Multi-view (MVS) networks when several oblique shots exist.
- Works where only imagery exists (no full survey), scales to the whole country.
- Lower accuracy; needs good training data.

## Training / evaluation data

- **Own drone surveys** of the 4 pilot areas → photogrammetry nDSM as labels (A gives labels for C).
- Open Buildings 2.5D (coarse, weak supervision / sanity prior).
- Public benchmarks with aerial imagery + DSM/nDSM for pretraining (e.g. ISPRS Vaihingen/Potsdam, IEEE GRSS Data Fusion Contest height datasets).
- Manual floor-count survey points.

Split by **neighbourhood**, not by tile, to measure generalisation.

## Metrics

1. Height MAE / RMSE on building pixels; bias for tall buildings.
2. Roof-mask IoU, obstruction detection F1.
3. **Downstream metric (the one that matters):** annual kWh per building vs the reference (photogrammetry) height tile through the same engine; target < 5 % median error.

## Practical constraints (Bangladesh)

- Drone flights require CAAB (Civil Aviation Authority of Bangladesh) permission; large parts of Dhaka (around HSIA airport — relevant for Uttara — cantonment, and other sensitive zones) are restricted. Plan permissions early, or partner with a licensed operator.
- Privacy: blur/omit oblique imagery of private spaces; publish only derived height tiles.

## Phases

1. Photogrammetry pipeline (A) for one surveyed block → height tile → compare against LOD1 results in RoofRay.
2. Roof/obstruction segmentation (B) → panels avoid tanks/stair rooms automatically.
3. Monocular model (C) trained on (A) labels → extend to unsurveyed areas.
4. Integrate as a `HeightSource` with source priority + confidence; dynamic API picks the best source per tile.
