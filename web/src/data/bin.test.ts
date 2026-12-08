import { readFileSync } from "node:fs";
import { describe, expect, it } from "vitest";
import { decode } from "./bin";

const dir = new URL("../__fixtures__/", import.meta.url);

describe("roofray-bin reader vs Python writer", () => {
  const bytes = readFileSync(new URL("container.bin", dir));
  const expected = JSON.parse(
    readFileSync(new URL("container.json", dir), "utf8")
  );
  const c = decode(
    bytes.buffer.slice(bytes.byteOffset, bytes.byteOffset + bytes.byteLength)
  );

  it("reads header and meta (incl. unicode)", () => {
    expect(c.kind).toBe(expected.kind);
    expect(c.meta).toEqual(expected.meta);
  });

  it("decodes every block exactly, incl. a misaligned float64", () => {
    expect(Object.keys(c.blocks)).toEqual(Object.keys(expected.blocks));
    for (const [name, e] of Object.entries<{
      dtype: string;
      shape: number[];
      values: number[];
    }>(expected.blocks)) {
      const b = c.blocks[name];
      expect(b.dtype).toBe(e.dtype);
      expect(b.shape).toEqual(e.shape);
      expect(Array.from(b.data)).toEqual(e.values); // float32 values in the fixture are exact doubles
    }
  });

  it("rejects non-containers", () => {
    const bad = new Uint8Array(12);
    new DataView(bad.buffer).setUint32(0, 4, true);
    bad.set(new TextEncoder().encode("{}  "), 4);
    expect(() => decode(bad.buffer)).toThrow(/roofray-bin/);
  });
});
