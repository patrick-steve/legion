import assert from "node:assert/strict";
import { test } from "node:test";
import { AppTokens, expiryOf } from "../src/tokens.ts";

const jwt = (expSeconds: number) => `h.${Buffer.from(JSON.stringify({ exp: expSeconds })).toString("base64url")}.s`;

test("reads a JWT's expiry and ignores tokens it can't read", () => {
  assert.equal(expiryOf(jwt(1000)), 1_000_000);
  assert.equal(expiryOf("not-a-jwt"), undefined);
  assert.equal(expiryOf("a.%%%.b"), undefined);
});

test("keeps the token that lasts longest and drops it once expired", () => {
  let now = 0;
  const tokens = new AppTokens(() => now);
  tokens.offer("site", jwt(3600)); // 1 h
  tokens.offer("site", jwt(14_400)); // 4 h: newer
  tokens.offer("site", jwt(7200)); // 2 h: older than the one held, ignored
  assert.equal(tokens.current("site"), jwt(14_400));
  assert.equal(tokens.minutesLeft("site"), 240);
  now = 14_400_000;
  assert.equal(tokens.current("site"), undefined);
  assert.equal(tokens.current("other-site"), undefined);
});

test("a token source falls back to the request's own token", () => {
  let now = 0;
  const tokens = new AppTokens(() => now);
  const source = tokens.source("site", jwt(60));
  assert.equal(source(), jwt(60));
  tokens.offer("site", jwt(14_400));
  assert.equal(source(), jwt(14_400));
  now = 20_000_000; // everything expired: still try the original rather than nothing
  assert.equal(source(), jwt(60));
});

test("credentials stored before hashing are converted on start-up and keep working", async () => {
  const { DatabaseSync } = await import("node:sqlite");
  const { mkdtempSync, rmSync } = await import("node:fs");
  const { tmpdir } = await import("node:os");
  const { join } = await import("node:path");
  const { Store } = await import("../src/store.ts");
  const dir = mkdtempSync(join(tmpdir(), "legion-store-"));
  const path = join(dir, "legion.db");
  try {
    new Store(path).close(); // today's schema
    const old = new DatabaseSync(path);
    old.prepare("INSERT INTO bridges (token, tenant_id, label, created_at) VALUES ('lb_old', 't1', 'PC', '2026-12-09')").run();
    old.close();
    const store = new Store(path);
    assert.equal(store.bridgeTenant("lb_old"), "t1");
    const db = new DatabaseSync(path);
    const stored = (db.prepare("SELECT token FROM bridges").get() as { token: string }).token;
    db.close();
    assert.match(stored, /^sha256:/);
    store.close();
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});
