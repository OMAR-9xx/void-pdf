import { describe, expect, it } from "vitest";
import { estimateWordRect, stepSearchIndex } from "./search";

describe("search", () => {
  it("estimates a tight word-level rect narrower than the full span width", () => {
    const full = { left: 100, bottom: 20, right: 300, top: 34 };
    const word = estimateWordRect("Void PDF Sample", full, 5, 8);
    expect(word.left).toBeCloseTo(100 + (200 * 5) / 15, 2);
    expect(word.right).toBeCloseTo(100 + (200 * 8) / 15, 2);
    expect(word.right - word.left).toBeLessThan(full.right - full.left);
  });

  it("wraps active match index cleanly", () => {
    expect(stepSearchIndex(0, -1, 3)).toBe(2);
    expect(stepSearchIndex(2, 1, 3)).toBe(0);
    expect(stepSearchIndex(0, 1, 0)).toBe(0);
  });
});
