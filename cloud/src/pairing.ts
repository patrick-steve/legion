// Pairing a Bridge by code: the "connect once" step of onboarding.
//
// An admin clicks "Connect a machine" in Jira and gets a short code. On the
// computer next to the machine they run the Bridge and type the code. The
// Bridge swaps the code (once, within 10 minutes) for its own long-lived
// credential, kept on that computer. Nobody copies a secret by hand.

import { createHash, randomBytes, randomInt } from "node:crypto";

/** Letters and digits that can't be mistaken for each other (no 0/O, 1/I/L). */
const ALPHABET = "23456789ABCDEFGHJKMNPQRSTUVWXYZ";
export const CODE_LENGTH = 6;
export const CODE_TTL_MS = 10 * 60_000;

export function newPairingCode(): string {
  let code = "";
  for (let index = 0; index < CODE_LENGTH; index++) code += ALPHABET[randomInt(ALPHABET.length)];
  return code;
}

/** What people type: "k7q-4mx", "K7Q 4MX" -> "K7Q4MX". */
export const normalizeCode = (text: string) => text.toUpperCase().replace(/[^0-9A-Z]/g, "");

/** How a code is shown: "K7Q-4MX". */
export const showCode = (code: string) => `${code.slice(0, 3)}-${code.slice(3)}`;

/** A Bridge's long-lived credential. Only its hash is stored. */
export const newBridgeCredential = () => `lb_${randomBytes(24).toString("base64url")}`;
export const hashCredential = (credential: string) => `sha256:${createHash("sha256").update(credential).digest("hex")}`;

/**
 * Throttles guessing: at most `max` failed attempts per caller per window,
 * and a global cap so spread-out guessing can't sweep the code space either.
 */
export class AttemptLimiter {
  private failures = new Map<string, number[]>();
  private max: number;
  private globalMax: number;
  private windowMs: number;
  private now: () => number;

  constructor(options: { max?: number; globalMax?: number; windowMs?: number; now?: () => number } = {}) {
    this.max = options.max ?? 10;
    this.globalMax = options.globalMax ?? 200;
    this.windowMs = options.windowMs ?? 60_000;
    this.now = options.now ?? Date.now;
  }

  private recent(key: string): number[] {
    const since = this.now() - this.windowMs;
    const list = (this.failures.get(key) ?? []).filter((at) => at > since);
    if (list.length) this.failures.set(key, list);
    else this.failures.delete(key);
    return list;
  }

  allowed(caller: string): boolean {
    return this.recent(caller).length < this.max && this.recent("*").length < this.globalMax;
  }

  fail(caller: string): void {
    for (const key of [caller, "*"]) this.failures.set(key, [...this.recent(key), this.now()]);
  }
}
