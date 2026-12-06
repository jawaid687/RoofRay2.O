import { describe, expect, it } from "vitest";
import { A } from "./assumptions";

describe("assumptions accessor", () => {
  it("reads sourced values", () => {
    expect(A("shadow.max_length")).toBe(500);
    expect(A("solar.refraction_pressure")).toBeCloseTo(1013.25);
  });
  it("throws on missing keys", () => {
    expect(() => A("nope.nothing")).toThrow(/not in shared/);
  });
});
