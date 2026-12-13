/** Thrown when an SSE data field is not valid JSON. Callers should surface this. */
export class SseParseError extends Error {
  constructor() {
    super("The analysis stream could not be read.");
    this.name = "SseParseError";
  }
}

/**
 * JSON.stringify leaves U+2028 and U+2029 raw. In a `data:` line those
 * characters end a JavaScript match, so the client drops the event.
 */
export function encodeSseData(data: unknown): string {
  return JSON.stringify(data).replace(/\u2028/g, "\\u2028").replace(/\u2029/g, "\\u2029");
}

export function encodeSseEvent(event: string, data: unknown): string {
  return `event: ${event}\ndata: ${encodeSseData(data)}\n\n`;
}

/**
 * One SSE event block, parsed the way the spec splits fields.
 * Comment and ping lines are ignored. Several `data:` lines are joined
 * with a newline. Invalid JSON is an error, not a skipped event.
 */
export function parseSseBlock(block: string): { event: string; data: unknown } | null {
  let event = "";
  const dataLines: string[] = [];
  let sawData = false;
  for (const line of block.split(/\r\n|\n|\r/)) {
    if (line === "" || line.startsWith(":")) continue;
    const colon = line.indexOf(":");
    const field = colon === -1 ? line : line.slice(0, colon);
    let value = colon === -1 ? "" : line.slice(colon + 1);
    if (value.startsWith(" ")) value = value.slice(1);
    if (field === "event") event = value;
    else if (field === "data") {
      sawData = true;
      dataLines.push(value);
    }
  }
  if (!sawData) return null;
  try {
    return { event: event || "message", data: JSON.parse(dataLines.join("\n")) };
  } catch {
    throw new SseParseError();
  }
}
