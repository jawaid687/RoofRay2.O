/**
 * Where the web app gets pipeline output (shared/schemas/web_export.md). Static files today; an API-backed
 * source later implements the same interface (ARCHITECTURE.md static → dynamic path).
 */
import { decode, type Container } from "./bin";

export type BBox = [number, number, number, number]; // [lon0, lat0, lon1, lat1]

export interface AreaEntry {
  area: string;
  synthetic: boolean;
  bbox_wgs84: BBox;
  n_buildings: number;
}

export interface Manifest {
  area: string;
  engine_version: string;
  synthetic: boolean;
  bbox_wgs84: BBox;
  centroid_latlon: [number, number]; // [lat, lon]: also the local ENU origin of the shadow math
  tiles: string[];
  utm_epsg: number; // CRS of chunk coordinates (EPSG:326zz)
  n_buildings: number;
  n_in_area: number;
  legend: { kwh_m2_yr: [number, number]; ground_sun_hours: [number, number] };
  colormaps: { heatmap: string; ground: string };
  files: {
    sun: string;
    chunks: string;
    buildings: string;
    heatmap: string;
    ground: string;
    [k: string]: unknown;
  };
  panel_default: { tilt: number; azimuth: number };
  sources: { attribution: string[]; [k: string]: unknown };
}

export interface BuildingProps {
  id: string;
  height_m: number;
  height_conf: number;
  in_area: boolean;
  roof_cells: number | null;
  kwh_m2_yr_mean: number | null;
  kwh_m2_yr_p90: number | null;
  kwh_m2_yr_horiz_mean: number | null;
  shading_loss_mean: number | null;
  poa_mwh_yr: number | null;
}

export interface BuildingFeature {
  type: "Feature";
  properties: BuildingProps;
  geometry: { type: "Polygon"; coordinates: number[][][] };
}

export interface Buildings {
  type: "FeatureCollection";
  features: BuildingFeature[];
}

export interface DataSource {
  index(): Promise<AreaEntry[]>;
  manifest(area: string): Promise<Manifest>;
  buildings(area: string): Promise<Buildings>;
  sun(area: string): Promise<Container>;
  chunk(area: string, id: string): Promise<Container>;
  /** URL of a per-tile PNG layer (BitmapLayer image). */
  tileImageUrl(
    area: string,
    layer: "heatmap" | "ground",
    tile: string
  ): Promise<string>;
}

type Fetch = (url: string) => Promise<Response>;

/** Files under `base` (dev: `/data`, served from data/export by vite.config.ts; prod: `VITE_DATA_BASE`). */
export class StaticDataSource implements DataSource {
  private manifests = new Map<string, Promise<Manifest>>();
  private readonly fetchFn: Fetch;

  constructor(
    readonly base: string = import.meta.env?.VITE_DATA_BASE ?? "/data",
    fetchFn?: Fetch
  ) {
    this.base = base.replace(/\/+$/, "");
    this.fetchFn = fetchFn ?? ((u) => fetch(u));
  }

  private async get(path: string): Promise<Response> {
    const url = `${this.base}/${path}`;
    const r = await this.fetchFn(url);
    if (!r.ok) throw new Error(`GET ${url}: ${r.status}`);
    return r;
  }

  private async file(
    area: string,
    key: "sun" | "buildings"
  ): Promise<Response> {
    const m = await this.manifest(area);
    return this.get(`${enc(area)}/${m.files[key]}`);
  }

  async index(): Promise<AreaEntry[]> {
    return (await (await this.get("index.json")).json()).areas;
  }

  manifest(area: string): Promise<Manifest> {
    let m = this.manifests.get(area);
    if (!m) {
      m = this.get(`${enc(area)}/manifest.json`).then((r) => r.json());
      m.catch(() => this.manifests.delete(area)); // don't cache failures
      this.manifests.set(area, m);
    }
    return m;
  }

  async buildings(area: string): Promise<Buildings> {
    return (await this.file(area, "buildings")).json();
  }

  async sun(area: string): Promise<Container> {
    return decode(await (await this.file(area, "sun")).arrayBuffer());
  }

  async chunk(area: string, id: string): Promise<Container> {
    const m = await this.manifest(area);
    const path = m.files.chunks.replace("{id}", enc(id));
    return decode(await (await this.get(`${enc(area)}/${path}`)).arrayBuffer());
  }

  async tileImageUrl(
    area: string,
    layer: "heatmap" | "ground",
    tile: string
  ): Promise<string> {
    const m = await this.manifest(area);
    return `${this.base}/${enc(area)}/${m.files[layer].replace("{tile}", enc(tile))}`;
  }
}

const enc = encodeURIComponent;
