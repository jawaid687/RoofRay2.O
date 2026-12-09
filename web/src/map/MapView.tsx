/**
 * MapLibre (Esri World Imagery) + deck.gl `MapboxOverlay` (overlaid). Display only (CLAUDE.md rule 1):
 * every layer shows a computed result (pipeline PNGs, worker shadow polygons, worker sun-hours image);
 * no renderer lighting or shadow maps are used.
 */
import { MapboxOverlay } from "@deck.gl/mapbox";
import {
  BitmapLayer,
  GeoJsonLayer,
  PathLayer,
  SolidPolygonLayer,
} from "@deck.gl/layers";
import type { Layer, PickingInfo } from "@deck.gl/core";
import * as maplibregl from "maplibre-gl";
import "maplibre-gl/dist/maplibre-gl.css";
// MapLibre 6 finds its worker next to its own module URL; Vite's dep pre-bundling moves the module, so point
// at the (self-contained) worker file explicitly. Works in dev and build.
import maplibreWorkerUrl from "maplibre-gl/dist/maplibre-gl-worker.mjs?url";
import { useEffect, useMemo, useRef, useState } from "react";
import type { BBox, BuildingFeature, Manifest } from "../data/source";
import { dataSource } from "../data/instance";
import type { PanelShape, RoofResult } from "../roof/analysis";
import { useStore } from "../state/store";
import { PANEL_OFFSET_PX } from "../ui/Panel";
import {
  colorAt,
  SHADING_LOSS_DOMAIN,
  type ColormapName,
} from "../ui/colormap";
import { tileKeyBounds } from "./tiles";

maplibregl.setWorkerUrl(maplibreWorkerUrl);

const ESRI_ATTR =
  "Imagery © Esri, Maxar, Earthstar Geographics, and the GIS User Community";

const STYLE: maplibregl.StyleSpecification = {
  version: 8,
  sources: {
    imagery: {
      type: "raster",
      tiles: [
        "https://server.arcgisonline.com/ArcGIS/rest/services/World_Imagery/MapServer/tile/{z}/{y}/{x}",
      ],
      tileSize: 256,
      maxzoom: 19,
      attribution: ESRI_ATTR,
    },
  },
  layers: [{ id: "imagery", type: "raster", source: "imagery" }],
};

const PITCH_3D = 55;
const DHAKA_VIEW = { center: [90.4, 23.79] as [number, number], zoom: 12 }; // before an area loads
const SHADOW_RGBA: [number, number, number, number] = [12, 14, 40, 120];
const PICK_ONLY_RGBA: [number, number, number, number] = [255, 255, 255, 1];
const OUT_OF_AREA_RGBA: [number, number, number, number] = [150, 150, 150, 200];
// Flat layers lie on (or just above) a surface: blend in draw order without writing depth, so they neither
// z-fight with each other nor hide later layers; extruded buildings still occlude them.
const FLAT = { depthWriteEnabled: false } as const;
const ROOF_SHADOW_LIFT_M = 0.05;
const ROOF_SHADOW_DEPTH_OFFSET = 5000; // extra deck polygon offset: pulls roof shadows in front of the roof top they lie on
const ROOF_CELLS_LIFT_M = 0.03; // selected roof: cell heatmap just above the roof top
const PANEL_LIFT_M = 0.3; // panels drawn flat at about rack height (the tilt is not drawn)
const UNCHOSEN_RGBA: [number, number, number, number] = [255, 255, 255, 40];
const SELECTED_RGBA: [number, number, number, number] = [80, 200, 255, 255];
/** Deck polygon offset that pulls a flat roof-top layer in front of the roof it lies on (draw order kept). */
const onRoofTop = ({
  layerIndex,
}: {
  layerIndex: number;
}): [number, number] => [0, -layerIndex * 100 - ROOF_SHADOW_DEPTH_OFFSET];

interface CellDatum {
  polygon: number[][];
  kwh: number;
}

function roofCells(r: RoofResult, z: number): CellDatum[] {
  const { corners, kwh } = r.cells;
  const out: CellDatum[] = [];
  for (let k = 0; k < kwh.length; k++) {
    const poly: number[][] = [];
    for (let q = 0; q < 4; q++)
      poly.push([corners[k * 8 + q * 2], corners[k * 8 + q * 2 + 1], z]);
    out.push({ polygon: poly, kwh: kwh[k] });
  }
  return out;
}

/**
 * The selected roof: `surface` = cell heatmap and usable outline just above the roof top (drawn before the roof
 * shadows, so the shadows show on it); `panels` = panels at rack height, coloured by shading loss (unchosen
 * candidates faint), drawn last.
 */
function roofLayers(
  r: RoofResult,
  manifest: Manifest,
  is3d: boolean
): { surface: Layer[]; panels: Layer } {
  const zCells = is3d ? r.heightM + ROOF_CELLS_LIFT_M : 0;
  const zPanels = is3d ? r.heightM + PANEL_LIFT_M : 0;
  const [lo, hi] = manifest.legend.kwh_m2_yr;
  const ramp = manifest.colormaps.heatmap as ColormapName;
  const [lossLo, lossHi] = SHADING_LOSS_DOMAIN;
  const surface = [
    new SolidPolygonLayer<CellDatum>({
      id: "roof-cells",
      data: roofCells(r, zCells),
      getPolygon: (d) => d.polygon as [number, number, number][],
      getFillColor: (d) => colorAt(ramp, d.kwh, lo, hi),
      parameters: FLAT,
      getPolygonOffset: onRoofTop,
    }),
    new PathLayer<[number, number][]>({
      id: "roof-usable",
      data: r.usable,
      getPath: (ring) =>
        [...ring, ring[0]].map(([x, y]) => [x, y, zCells]) as [
          number,
          number,
          number,
        ][],
      getColor: [255, 255, 255, 230],
      getWidth: 2,
      widthUnits: "pixels",
      parameters: FLAT,
    }),
  ];
  const panels = new SolidPolygonLayer<PanelShape>({
    id: "roof-panels",
    data: r.panels,
    getPolygon: (p) =>
      p.ring.map(([x, y]) => [x, y, zPanels]) as [number, number, number][],
    getFillColor: (p) =>
      p.chosen
        ? colorAt("shading_loss", p.shadingLoss, lossLo, lossHi)
        : UNCHOSEN_RGBA,
    pickable: true,
    parameters: FLAT,
    getPolygonOffset: onRoofTop,
  });
  return { surface, panels };
}

/** Computed shadow polygons (lon/lat rings, optional z) as a translucent fill. */
function shadowLayer(
  id: string,
  data: number[][][][],
  getPolygonOffset?: (p: { layerIndex: number }) => [number, number]
) {
  return new SolidPolygonLayer<number[][][]>({
    id,
    data,
    getPolygon: (p) => p as [number, number][][],
    getFillColor: SHADOW_RGBA,
    parameters: FLAT,
    ...(getPolygonOffset ? { getPolygonOffset } : {}),
  });
}

interface TileImages {
  area: string;
  heatmap: { key: string; url: string; bounds: BBox }[];
  ground: { key: string; url: string; bounds: BBox }[];
}

function useTileImages(m: Manifest | null): TileImages | null {
  const [t, setT] = useState<TileImages | null>(null);
  useEffect(() => {
    if (!m) return;
    let stale = false;
    const urls = (layer: "heatmap" | "ground") =>
      Promise.all(
        m.tiles.map(async (key) => ({
          key,
          url: await dataSource.tileImageUrl(m.area, layer, key),
          bounds: tileKeyBounds(key),
        }))
      );
    Promise.all([urls("heatmap"), urls("ground")])
      .then(([heatmap, ground]) => {
        if (!stale) setT({ area: m.area, heatmap, ground });
      })
      .catch((e) => {
        if (!stale)
          useStore.getState().set({
            error: `heatmap tiles: ${e instanceof Error ? e.message : String(e)}`,
          });
      });
    return () => {
      stale = true;
    };
  }, [m]);
  return t && m && t.area === m.area ? t : null;
}

function buildingTooltip(info: PickingInfo): string | null {
  if (info.layer?.id === "roof-panels") {
    const p = info.object as PanelShape | undefined;
    if (!p) return null;
    return `Panel shading loss ${(p.shadingLoss * 100).toFixed(1)} %${p.chosen ? "" : " (not in this layout)"}`;
  }
  const f = info.object as BuildingFeature | undefined;
  if (!f?.properties) return null;
  const p = f.properties;
  const fmt = (v: number | null, d = 0) => (v === null ? "–" : v.toFixed(d));
  return [
    `Building ${p.id}${p.in_area ? "" : " (outside area)"}`,
    `Height ${p.height_m.toFixed(1)} m (confidence ${p.height_conf.toFixed(2)})`,
    p.in_area
      ? `Roof yield ${fmt(p.kwh_m2_yr_mean)} kWh/m²/yr (p90 ${fmt(p.kwh_m2_yr_p90)})`
      : "",
    p.in_area && p.shading_loss_mean !== null
      ? `Shading loss ${(p.shading_loss_mean * 100).toFixed(1)} %`
      : "",
  ]
    .filter(Boolean)
    .join("\n");
}

export function MapView() {
  const el = useRef<HTMLDivElement>(null);
  const mapRef = useRef<maplibregl.Map | null>(null);
  const overlayRef = useRef<MapboxOverlay | null>(null);
  const [loaded, setLoaded] = useState(false);

  const manifest = useStore((s) => s.manifest);
  const buildings = useStore((s) => s.buildings);
  const view = useStore((s) => s.view);
  const layers = useStore((s) => s.layers);
  const frame = useStore((s) => s.frame);
  const hours = useStore((s) => s.hours);
  const selected = useStore((s) => s.selected);
  const roof = useStore((s) => s.roof);
  const tiles = useTileImages(manifest);

  useEffect(() => {
    const map = new maplibregl.Map({
      container: el.current!,
      style: STYLE,
      ...DHAKA_VIEW,
      maxPitch: 75,
      attributionControl: false,
    });
    map.addControl(
      new maplibregl.NavigationControl({ visualizePitch: true }),
      "top-right"
    );
    map.addControl(
      new maplibregl.ScaleControl({ unit: "metric" }),
      "bottom-right"
    );
    // Overlaid, not interleaved: deck.gl 9.4's interleaved path reads MapLibre's private `map.transform`, which
    // MapLibre 6 removed (crash in getViewport). Overlaid mode uses public getters only; the basemap is a single
    // raster layer, so there is nothing to interleave with.
    const overlay = new MapboxOverlay({
      interleaved: false,
      layers: [],
      getTooltip: buildingTooltip,
    });
    map.addControl(overlay);
    map.on("load", () => setLoaded(true));
    mapRef.current = map;
    overlayRef.current = overlay;
    if (import.meta.env.DEV)
      (globalThis as unknown as { __roofrayMap: maplibregl.Map }).__roofrayMap =
        map;
    return () => {
      map.remove();
      mapRef.current = null;
      overlayRef.current = null;
    };
  }, []);

  // fly to a newly loaded area
  useEffect(() => {
    const map = mapRef.current;
    if (!map || !manifest) return;
    const [w, s, e, n] = manifest.bbox_wgs84;
    map.fitBounds(
      [
        [w, s],
        [e, n],
      ],
      {
        padding: { top: 60, bottom: 60, right: 60, left: PANEL_OFFSET_PX + 60 },
        pitch: useStore.getState().view === "3d" ? PITCH_3D : 0,
        bearing: 0,
        duration: 1200,
      }
    );
  }, [manifest]);

  useEffect(() => {
    mapRef.current?.easeTo({
      pitch: view === "3d" ? PITCH_3D : 0,
      duration: 600,
    });
  }, [view]);

  const hoursImage = useMemo(
    () =>
      hours && hours.frames > 0
        ? new ImageData(
            new Uint8ClampedArray(hours.data),
            hours.width,
            hours.height
          )
        : null,
    [hours]
  );

  const deckLayers = useMemo(() => {
    if (!manifest) return [];
    const out: Layer[] = [];
    const is3d = view === "3d";
    if (tiles && layers.ground)
      for (const t of tiles.ground)
        out.push(
          new BitmapLayer({
            id: `ground-${t.key}`,
            image: t.url,
            bounds: t.bounds,
            parameters: FLAT,
          })
        );
    if (tiles && layers.heatmap)
      for (const t of tiles.heatmap)
        out.push(
          new BitmapLayer({
            id: `heatmap-${t.key}`,
            image: t.url,
            bounds: t.bounds,
            parameters: FLAT,
          })
        );
    if (hoursImage && hours && layers.hours)
      out.push(
        new BitmapLayer({
          id: "sun-hours",
          image: hoursImage,
          bounds: hours.bounds,
          opacity: 0.85,
          parameters: FLAT,
        })
      );
    if (frame && layers.shadows)
      out.push(shadowLayer("ground-shadows", frame.ground));
    if (buildings) {
      const [lo, hi] = manifest.legend.kwh_m2_yr;
      const ramp = manifest.colormaps.heatmap as ColormapName;
      out.push(
        new GeoJsonLayer({
          id: "buildings",
          data: buildings as unknown as GeoJSON.FeatureCollection,
          extruded: is3d,
          filled: true, // 2D: near-transparent fill, so the heatmap shows through and the roof stays pickable
          stroked: !is3d,
          wireframe: false,
          pickable: true,
          autoHighlight: true,
          highlightColor: [255, 255, 255, 90],
          lineWidthUnits: "pixels",
          getLineWidth: 1,
          getLineColor: (f) =>
            (f.properties as BuildingFeature["properties"]).id === selected
              ? SELECTED_RGBA
              : [255, 255, 255, 140],
          getElevation: (f) =>
            (f.properties as BuildingFeature["properties"]).height_m,
          getFillColor: (f) => {
            const p = f.properties as BuildingFeature["properties"];
            if (!is3d) return PICK_ONLY_RGBA;
            return p.in_area && p.kwh_m2_yr_mean !== null
              ? colorAt(ramp, p.kwh_m2_yr_mean, lo, hi)
              : OUT_OF_AREA_RGBA;
          },
          // Wall tint only (reads as 3D). Never a shade source: shade is the computed polygons (CLAUDE.md rule 1).
          material: {
            ambient: 0.6,
            diffuse: 0.5,
            shininess: 8,
            specularColor: [40, 40, 40],
          },
          updateTriggers: {
            getFillColor: [lo, hi, ramp, is3d],
            getLineColor: [selected],
          },
          onClick: (info) => {
            const p = (info.object as BuildingFeature | undefined)?.properties;
            // only in-area buildings have a chunk; clicking anything else clears the selection
            useStore.getState().set({ selected: p?.in_area ? p.id : null });
          },
        })
      );
    }
    const roofShown =
      roof && roof.id === selected ? roofLayers(roof, manifest, is3d) : null;
    if (roofShown) out.push(...roofShown.surface);
    if (frame && layers.shadows && frame.roofs.length) {
      // 3D: at the roof height (+ lift); 2D: flat buildings, so flat shadows (z would shift them under perspective)
      const roofPolys = frame.roofs.flatMap((r) =>
        r.polygons.map((poly) =>
          poly.map((ring) =>
            ring.map(([x, y, z]) =>
              is3d ? [x, y, z + ROOF_SHADOW_LIFT_M] : [x, y]
            )
          )
        )
      );
      out.push(shadowLayer("roof-shadows", roofPolys, onRoofTop));
    }
    if (roofShown) out.push(roofShown.panels);
    return out;
  }, [
    manifest,
    buildings,
    tiles,
    view,
    layers,
    frame,
    hours,
    hoursImage,
    selected,
    roof,
  ]);

  useEffect(() => {
    if (loaded) overlayRef.current?.setProps({ layers: deckLayers });
  }, [deckLayers, loaded]);

  // one attribution control: basemap + the area's data sources (PVGIS, buildings)
  useEffect(() => {
    const map = mapRef.current;
    if (!map) return;
    const ctl = new maplibregl.AttributionControl({
      compact: false,
      customAttribution: manifest?.sources.attribution ?? [],
    });
    map.addControl(ctl, "bottom-left");
    return () => {
      // map.remove() (unmount) already detached it; removing twice throws inside MapLibre
      if (mapRef.current === map && map.hasControl(ctl)) map.removeControl(ctl);
    };
  }, [manifest]);

  return <div ref={el} className="map" />;
}
