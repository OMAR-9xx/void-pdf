import { describe, expect, it } from "vitest";
import { zoomPrefToInitial } from "./settings";

describe("settings", () => {
  it("maps default zoom preferences to tab initial fitMode and zoom", () => {
    expect(zoomPrefToInitial("fitWidth")).toEqual({ fitMode: "fitWidth", zoom: 1.0 });
    expect(zoomPrefToInitial("fitPage")).toEqual({ fitMode: "fitPage", zoom: 1.0 });
    expect(zoomPrefToInitial("100%")).toEqual({ fitMode: "custom", zoom: 1.0 });
  });
});
