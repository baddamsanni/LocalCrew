import { describe, expect, it } from "vitest";
import { baseSpecs, guessGpuBackend } from "../src/hardware.js";

describe("hardware detection", () => {
  it("reports real machine facts", () => {
    const specs = baseSpecs();
    expect(specs.totalRamGb).toBeGreaterThan(0);
    expect(["darwin", "linux", "win32"]).toContain(specs.platform);
    expect(specs.cpuModel.length).toBeGreaterThan(0);
  });

  it("heuristic: Apple Silicon implies Metal", () => {
    expect(guessGpuBackend("darwin", "arm64")).toBe("metal");
  });
});
