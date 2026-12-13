import { describe, expect, it } from "vitest";
import { encodeSseEvent, parseSseBlock, SseParseError } from "./sse";

describe("SSE events", () => {
  it("escapes U+2028 and U+2029 so they stay inside the data line", () => {
    const title = "Word\u2028paste\u2029here";
    const encoded = encodeSseEvent("result", { title });
    expect(encoded).not.toContain("\u2028");
    expect(encoded).not.toContain("\u2029");
    expect(encoded).toContain("\\u2028");
    expect(encoded).toContain("\\u2029");
    expect(parseSseBlock(encoded.trimEnd())).toEqual({ event: "result", data: { title } });
  });

  it("reads a raw U+2028 inside a data field instead of stopping the match", () => {
    const block = `event: result\ndata: {"title":"Word\u2028paste"}\n`;
    expect(parseSseBlock(block)).toEqual({ event: "result", data: { title: "Word\u2028paste" } });
  });

  it("joins continued data lines and ignores a ping", () => {
    const block = ": ping\nevent: stage\ndata: {\"stage\":\ndata: \"ingest\"}";
    expect(parseSseBlock(block)).toEqual({ event: "stage", data: { stage: "ingest" } });
    expect(parseSseBlock(": ping")).toBeNull();
  });

  it("reports JSON that cannot be parsed", () => {
    expect(() => parseSseBlock("event: result\ndata: {not json")).toThrow(SseParseError);
    expect(() => parseSseBlock("event: result\ndata: {not json")).toThrow(/could not be read/);
  });
});
