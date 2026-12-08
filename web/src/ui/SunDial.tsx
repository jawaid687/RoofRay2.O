/**
 * Sky compass: north up, azimuth clockwise, zenith at the centre, horizon at the rim (radius ∝ zenith angle).
 * Shows today's sun path (from the same NOAA position as the shadows) and the current sun.
 */
import { useMemo } from "react";
import type { Sun } from "../shade/geometry";
import { daySchedule } from "../shade/simulator";

const R = 52;
const C = 64;

function xy(s: Sun): [number, number] {
  const r = (R * (90 - Math.max(0, s.altitude))) / 90;
  const a = (s.azimuth * Math.PI) / 180;
  return [C + r * Math.sin(a), C - r * Math.cos(a)];
}

export function SunDial(props: {
  year: number;
  doy: number;
  lat: number;
  lon: number;
  sun: Sun | null;
}) {
  const { year, doy, lat, lon, sun } = props;
  const path = useMemo(() => {
    const pts = daySchedule(year, doy, lat, lon, 10).map((f) => xy(f.sun));
    return pts
      .map(([x, y], i) => `${i ? "L" : "M"}${x.toFixed(1)},${y.toFixed(1)}`)
      .join(" ");
  }, [year, doy, lat, lon]);
  const up = sun && sun.altitude > 0;
  const [sx, sy] = sun ? xy(sun) : [C, C];
  return (
    <svg
      className="sundial"
      viewBox="0 0 128 128"
      role="img"
      aria-label="Sun position"
    >
      <circle cx={C} cy={C} r={R} className="dial-horizon" />
      <circle cx={C} cy={C} r={(R * 60) / 90} className="dial-ring" />
      <circle cx={C} cy={C} r={(R * 30) / 90} className="dial-ring" />
      {(["N", "E", "S", "W"] as const).map((t, k) => {
        const a = (k * Math.PI) / 2;
        return (
          <text
            key={t}
            x={C + (R + 8) * Math.sin(a)}
            y={C - (R + 8) * Math.cos(a) + 3.5}
            className="dial-label"
          >
            {t}
          </text>
        );
      })}
      <path d={path} className="dial-path" />
      {up && <line x1={C} y1={C} x2={sx} y2={sy} className="dial-ray" />}
      {up && <circle cx={sx} cy={sy} r={6} className="dial-sun" />}
    </svg>
  );
}
