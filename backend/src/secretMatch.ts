/** Header for `GET /api/health?probe=1`. Compared with the `HEALTH_PROBE_SECRET` worker secret. */
export const HEALTH_PROBE_HEADER = "X-Aletheia-Probe";

const MAX_SECRET_CHARS = 256;

/**
 * SHA-256 both sides and compare the digests byte by byte so the check does
 * not return early on the first differing character.
 */
export async function secretMatches(provided: string, expected: string): Promise<boolean> {
  if (!expected || provided.length > MAX_SECRET_CHARS || expected.length > MAX_SECRET_CHARS) return false;
  const encoder = new TextEncoder();
  const [left, right] = await Promise.all([
    crypto.subtle.digest("SHA-256", encoder.encode(provided)),
    crypto.subtle.digest("SHA-256", encoder.encode(expected)),
  ]);
  const a = new Uint8Array(left);
  const b = new Uint8Array(right);
  let diff = 0;
  for (let i = 0; i < a.length; i += 1) diff |= (a[i] ?? 0) ^ (b[i] ?? 0);
  return diff === 0;
}
