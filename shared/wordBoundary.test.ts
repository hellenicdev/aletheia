import { describe, expect, it } from "vitest";
// @ts-expect-error The page tsconfig has no Node types. Vitest runs this file in Node.
import { readdirSync, readFileSync, statSync } from "node:fs";
// @ts-expect-error The page tsconfig has no Node types. Vitest runs this file in Node.
import { join } from "node:path";

function sourceFiles(root: string): string[] {
  const out: string[] = [];
  for (const name of readdirSync(root)) {
    if (name === "node_modules" || name === "dist") continue;
    const path = join(root, name);
    if (statSync(path).isDirectory()) out.push(...sourceFiles(path));
    else if (/\.tsx?$/.test(name) && !name.endsWith(".test.ts")) out.push(path);
  }
  return out;
}

/** `\b` is ASCII-only. It must not sit next to a Greek or other non-ASCII letter. */
function boundaryTouchesNonAsciiLetter(line: string): boolean {
  for (const mark of line.matchAll(/\\b/g)) {
    const index = mark.index ?? 0;
    if (sideHasNonAsciiLetter(line.slice(index + 2, index + 48), "forward")) return true;
    if (sideHasNonAsciiLetter(line.slice(Math.max(0, index - 48), index), "backward")) return true;
  }
  return false;
}

function sideHasNonAsciiLetter(text: string, direction: "forward" | "backward"): boolean {
  const chars = direction === "forward" ? [...text] : [...text].reverse();
  for (const char of chars) {
    if (/\p{L}/u.test(char) && char.charCodeAt(0) > 127) return true;
    if (/[A-Za-z0-9]/.test(char)) return false;
  }
  return false;
}

describe("word boundaries", () => {
  it("does not use \\b next to a non-ASCII letter", () => {
    const failures: string[] = [];
    for (const root of ["shared", "backend/src"]) {
      for (const file of sourceFiles(root)) {
        const lines = readFileSync(file, "utf8").split("\n");
        lines.forEach((line, index) => {
          if (boundaryTouchesNonAsciiLetter(line)) failures.push(`${file}:${index + 1}`);
        });
      }
    }
    expect(failures).toEqual([]);
  });
});
