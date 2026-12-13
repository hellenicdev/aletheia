import { describe, expect, it } from "vitest";
import { DEFAULT_ORIGINS, resolveConfig } from "../src/config";
import { originAllowed } from "../src/cors";

describe("origin allow list", () => {
  it("uses the configured list for every caller", () => {
    const allowed = resolveConfig({}).allowedOrigins;
    expect(allowed).toEqual(DEFAULT_ORIGINS);
    expect(originAllowed("https://hellenicdev.github.io", allowed)).toBe(true);
    expect(originAllowed("https://hellenicdev.eu", allowed)).toBe(true);
    expect(originAllowed("https://www.hellenicdev.eu", allowed)).toBe(true);
    expect(originAllowed("http://127.0.0.1:5173", allowed)).toBe(true);
    expect(originAllowed("http://localhost:9999", allowed)).toBe(false);
    expect(originAllowed("https://evil.example", allowed)).toBe(false);
    expect(originAllowed(null, allowed)).toBe(false);
  });

  it("drops GitHub Pages when it is not on ALLOWED_ORIGINS", () => {
    const allowed = resolveConfig({ ALLOWED_ORIGINS: "https://hellenicdev.eu" }).allowedOrigins;
    expect(originAllowed("https://hellenicdev.github.io", allowed)).toBe(false);
    expect(originAllowed("https://hellenicdev.eu", allowed)).toBe(true);
  });
});
