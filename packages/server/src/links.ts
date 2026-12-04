import crypto from "node:crypto";
import path from "node:path";

/**
 * Stateless, cryptographically signed file-link tokens for `GET /dl/:token/:filename`.
 *
 * A token encodes `{p: absolutePath, e: expiryEpochSec}` as base64url JSON plus
 * a truncated HMAC-SHA256 over that payload + filename — so a link is only
 * valid for the exact file+name it was minted for, expires on its own (no
 * sweeper needed), and re-validates against the Local Mac allowlist at serve
 * time (a token minted while a folder was approved dies if it's removed).
 */
export class SignedLinkStore {
  constructor(
    private secret: string,
    private isAllowed: (p: string) => boolean,
  ) {}

  private sig(payloadB64: string): string {
    return crypto.createHmac("sha256", this.secret).update(payloadB64).digest("base64url").slice(0, 27);
  }

  /** Mint a token for an absolute file path (allowlist-checked up front). */
  mint(absPath: string, ttlSec: number): { token: string; expiresAt: number } | { error: string } {
    const resolved = path.resolve(absPath);
    if (!this.isAllowed(resolved)) return { error: `Path is outside the approved folders: ${resolved}` };
    const e = Math.floor(Date.now() / 1000) + Math.max(30, ttlSec);
    const payload = Buffer.from(JSON.stringify({ p: resolved, e }), "utf8").toString("base64url");
    return { token: `${payload}.${this.sig(payload)}`, expiresAt: e * 1000 };
  }

  /**
   * Verify a token for a filename as it appears in the URL.
   * `forName` must equal the real basename — otherwise 403.
   */
  verify(token: string, forName?: string): { path: string; expiresAt: number } | { error: string; code: number } {
    const dot = token.lastIndexOf(".");
    if (dot <= 0) return { error: "malformed link token", code: 403 };
    const payload = token.slice(0, dot);
    const sig = token.slice(dot + 1);
    if (sig !== this.sig(payload)) return { error: "invalid link signature", code: 403 };
    let parsed: { p?: string; e?: number };
    try {
      parsed = JSON.parse(Buffer.from(payload, "base64url").toString("utf8")) as { p?: string; e?: number };
    } catch {
      return { error: "malformed link token", code: 403 };
    }
    const resolved = parsed.p ? path.resolve(parsed.p) : "";
    if (!resolved || typeof parsed.e !== "number") return { error: "malformed link token", code: 403 };
    if (parsed.e * 1000 < Date.now()) return { error: "link expired — ask for a fresh one", code: 401 };
    if (forName && forName !== path.basename(resolved)) return { error: "link does not match this filename", code: 403 };
    if (!this.isAllowed(resolved)) return { error: "file is no longer inside an approved folder", code: 403 };
    return { path: resolved, expiresAt: parsed.e * 1000 };
  }
}
