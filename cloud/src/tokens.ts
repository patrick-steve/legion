// The newest Jira app token for each site.
//
// Legion writes the run record, attachments and repair tickets when a run
// ends, which for a long simulation can be hours after the request that
// started it. Atlassian's app system token lasts 2–4 hours from delivery and
// cannot be refreshed on demand; a fresh one arrives with every call Forge
// makes to Legion. So Legion keeps the newest token per site, and every Jira
// write asks for it at the moment of writing. An hourly Forge scheduled
// trigger (manifest: legion-token-refresh) guarantees a fresh one arrives even
// when nobody is using Jira. Tokens are held in memory only.

/** Milliseconds since epoch when a JWT expires, or undefined if unreadable. */
export function expiryOf(token: string): number | undefined {
  const payload = token.split(".")[1];
  if (!payload) return undefined;
  try {
    const claims = JSON.parse(Buffer.from(payload, "base64url").toString("utf8")) as { exp?: unknown };
    return typeof claims.exp === "number" ? claims.exp * 1000 : undefined;
  } catch {
    return undefined;
  }
}

/** Atlassian guarantees a delivered token at least this long. */
const MIN_TTL_MS = 2 * 60 * 60_000;

export class AppTokens {
  private byTenant = new Map<string, { token: string; expires: number }>();
  private now: () => number;

  constructor(now: () => number = Date.now) {
    this.now = now;
  }

  /** Keeps the token if it outlives the one already held. */
  offer(tenantId: string, token: string): void {
    const expires = expiryOf(token) ?? this.now() + MIN_TTL_MS;
    const held = this.byTenant.get(tenantId);
    if (!held || expires >= held.expires) this.byTenant.set(tenantId, { token, expires });
  }

  /** The newest unexpired token for a site. */
  current(tenantId: string): string | undefined {
    const held = this.byTenant.get(tenantId);
    return held && held.expires > this.now() ? held.token : undefined;
  }

  /** Minutes the held token has left (for logs). */
  minutesLeft(tenantId: string): number | undefined {
    const held = this.byTenant.get(tenantId);
    return held ? Math.round((held.expires - this.now()) / 60_000) : undefined;
  }

  /** A token source for a JiraClient: the newest token, else the one the request brought. */
  source(tenantId: string, fallback: string): () => string {
    this.offer(tenantId, fallback);
    return () => this.current(tenantId) ?? fallback;
  }
}
