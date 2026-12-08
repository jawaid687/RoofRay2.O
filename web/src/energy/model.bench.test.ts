import { readFileSync } from "node:fs";
import { it } from "vitest";
import { decode } from "../data/bin";
import { orientation, panelDc, sunInputs } from "./model";

// BENCH=1 pnpm exec vitest run src/energy/model.bench.test.ts
it.skipIf(!process.env.BENCH)("orientation + 100 panels", () => {
  const buf = readFileSync(
    new URL("../__fixtures__/energy_sun.bin", import.meta.url)
  );
  const sun = sunInputs(
    decode(buf.buffer.slice(buf.byteOffset, buf.byteOffset + buf.byteLength))
  );
  const vbar = new Float64Array(sun.nPatches).fill(0.9);
  const spec = {
    p_stc_w: 545,
    gamma_p_pct_per_c: -0.35,
    bifacial: false,
    lid: false,
  };
  const acc = new Float64Array(sun.nHours * sun.nSub);
  for (let rep = 0; rep < 3; rep++) {
    let t = performance.now();
    const o = orientation(sun, 22, 180);
    const tO = performance.now() - t;
    t = performance.now();
    for (let p = 0; p < 100; p++)
      panelDc(sun, o, { vbar, svf: 0.9 }, spec, acc);
    console.log(
      `orientation ${tO.toFixed(1)} ms, 100 panels ${(performance.now() - t).toFixed(1)} ms`
    );
  }
});
