import { describe, expect, it } from "vitest";
import {
  VIEW_MARGIN,
  anchoredAxisScroll,
  anchoredContinuousScroll,
  anchoredSingleScroll,
  buildContinuousLayout,
  exactTargetWidthPx,
  scalePercentForRender,
  wheelDeltaToZoomFactor,
} from "./zoom";

describe("zoom-anchor scroll math", () => {
  it("centered -> overflowing stays centered around anchor instead of snapping left", () => {
    // Page width 600 inside 800 viewport (centered). Scaling 2x -> 1200 (content 1248, max 448).
    // Page center (24 + 600 = 624) under anchor 400 => scroll = 224.
    const scroll = anchoredAxisScroll(0, 600, 1200, 800, 400, VIEW_MARGIN);
    expect(scroll).toBeCloseTo(224, 3);
  });

  it("overflowing -> overflowing preserves focal point and reverses cleanly", () => {
    const scroll = anchoredAxisScroll(300, 1200, 1800, 800, 200, VIEW_MARGIN);
    expect(scroll).toBeCloseTo(538, 3);

    const restored = anchoredAxisScroll(scroll, 1800, 1200, 800, 200, VIEW_MARGIN);
    expect(restored).toBeCloseTo(300, 3);
  });

  it("overflowing -> centered resets cleanly to 0", () => {
    const scroll = anchoredAxisScroll(300, 1200, 600, 800, 400, VIEW_MARGIN);
    expect(scroll).toBe(0);
  });

  it("preserves vertical focal point across zoom in and zoom out", () => {
    const pages = [
      { widthPt: 600, heightPt: 800, rotation: 0 },
      { widthPt: 600, heightPt: 800, rotation: 0 },
      { widthPt: 600, heightPt: 800, rotation: 0 },
    ];
    const vpW = 800;
    const vpH = 600;
    const anchorX = 400;
    const anchorY = 250;
    const oldLayout = buildContinuousLayout(pages, 1.0, vpW);
    const targetRelY = 0.35;
    const oldScroll = {
      x: 0,
      y: oldLayout.slots[1].top + targetRelY * oldLayout.slots[1].height - anchorY,
    };

    const zoomed = anchoredContinuousScroll(pages, 1.0, 1.5, oldScroll, vpW, vpH, anchorX, anchorY);
    const newLayout = buildContinuousLayout(pages, 1.5, vpW);
    const newRelY = (zoomed.y + anchorY - newLayout.slots[1].top) / newLayout.slots[1].height;
    expect(newRelY).toBeCloseTo(targetRelY, 3);

    const restored = anchoredContinuousScroll(pages, 1.5, 1.0, zoomed, vpW, vpH, anchorX, anchorY);
    expect(restored.y).toBeCloseTo(oldScroll.y, 2);

    const singleIn = anchoredSingleScroll(pages[0], 1.0, 1.5, { x: 0, y: 200 }, vpW, vpH, anchorX, anchorY);
    const singleOut = anchoredSingleScroll(pages[0], 1.5, 1.0, singleIn, vpW, vpH, anchorX, anchorY);
    expect(singleOut.y).toBeCloseTo(200, 2);
  });

  it("preserves exact 1% render scale and computes exact physical pixel width", () => {
    expect(scalePercentForRender(1.0, 1.0)).toBe(100);
    expect(scalePercentForRender(1.01, 1.0)).toBe(101);
    expect(scalePercentForRender(1.03, 1.25)).toBe(129);
    expect(scalePercentForRender(1.5, 2.0)).toBe(300);
    expect(exactTargetWidthPx(838, 1.25)).toBe(1048);
    expect(exactTargetWidthPx(612, 2.0)).toBe(1224);
  });

  it("maps touchpad pinch and wheel deltas to smooth bounded zoom factors", () => {
    expect(wheelDeltaToZoomFactor(0, 0)).toBe(1.0);
    expect(wheelDeltaToZoomFactor(Number.NaN, 0)).toBe(1.0);
    expect(wheelDeltaToZoomFactor(-4, 0)).toBeGreaterThan(1.0);
    expect(wheelDeltaToZoomFactor(-4, 0)).toBeLessThan(1.05);
    expect(wheelDeltaToZoomFactor(4, 0)).toBeLessThan(1.0);
    expect(wheelDeltaToZoomFactor(4, 0)).toBeGreaterThan(0.95);
    // Extreme deltas are clamped safely.
    expect(wheelDeltaToZoomFactor(-5000, 0)).toBe(2.0);
    expect(wheelDeltaToZoomFactor(5000, 0)).toBe(0.5);
  });
});
