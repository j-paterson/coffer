/**
 * When an issuer replaces a card, the aggregator reports it under a new
 * account id. The new id is merged into the original (merged_into), and the
 * fresh balance assertions land on the NEW id. The debt view must report the
 * latest assertion across the canonical account and everything merged into
 * it — not the stale balance frozen on the canonical id.
 */

import { test, expect, beforeEach, afterEach } from "bun:test";
import { Database } from "bun:sqlite";
import { Hono } from "hono";
import debtRoute from "../debt";
import type { Ctx } from "../../ctx";
import { applyMigrations } from "../../db";

let db: Database;
beforeEach(() => {
  db = new Database(":memory:");
  applyMigrations(db);
  const acct = (id: string, mergedInto: string | null = null) =>
    db
      .prepare(
        `INSERT INTO accounts (id, display_name, institution, type, currency, active, mode, merged_into)
         VALUES (?, ?, 'Bank', 'credit', 'USD', 1, 'live', ?)`,
      )
      .run(id, id, mergedInto);
  const assert = (id: string, asOf: string, usd: number) =>
    db
      .prepare(
        `INSERT INTO balance_assertions (account_id, as_of, expected_usd, source)
         VALUES (?, ?, ?, 'feed')`,
      )
      .run(id, asOf, usd);

  // Replaced card: old id stops reporting, new id merged into it.
  acct("card:old");
  acct("card:new", "card:old");
  assert("card:old", "2026-01-31", -1200);
  assert("card:new", "2026-01-31", -1200);
  assert("card:new", "2026-03-31", -250);

  // Untouched card.
  acct("card:plain");
  assert("card:plain", "2026-03-31", -500);

  // Replaced card now paid off: must drop out of the debt list.
  acct("card:paid");
  acct("card:paid2", "card:paid");
  assert("card:paid", "2026-01-31", -100);
  assert("card:paid2", "2026-03-31", 0);
});
afterEach(() => db.close());

function makeApp(d: Database) {
  const app = new Hono<{ Variables: { ctx: Ctx } }>();
  const ctx: Ctx = { db: d, today: "2026-03-31" };
  app.use("*", async (c, next) => {
    c.set("ctx", ctx);
    await next();
  });
  app.route("/api/debt", debtRoute);
  return app;
}

test("debt balance follows the newest assertion across merged accounts", async () => {
  const res = await makeApp(db).request("/api/debt");
  expect(res.status).toBe(200);
  const body = (await res.json()) as {
    accounts: { account_id: string; balance: number }[];
    total_debt: number;
  };
  const byId = Object.fromEntries(body.accounts.map((a) => [a.account_id, a.balance]));
  expect(byId).toEqual({ "card:old": 250, "card:plain": 500 });
  expect(body.total_debt).toBeCloseTo(750, 2);
});

test("on a same-day tie the most recently refreshed member wins", async () => {
  db.prepare(
    `INSERT INTO accounts (id, display_name, institution, type, currency, active, mode, merged_into, provider_refreshed_at)
     VALUES ('card:a', 'a', 'Bank', 'credit', 'USD', 1, 'live', NULL, '2026-01-31T00:00:00Z'),
            ('card:b', 'b', 'Bank', 'credit', 'USD', 1, 'live', 'card:a', '2026-03-31T00:00:00Z')`,
  ).run();
  // 'card:a' sorts first by id, but its balance is the frozen one.
  db.prepare(`INSERT INTO balance_assertions (account_id, as_of, expected_usd, source) VALUES ('card:a', '2026-03-31', -900, 'feed'), ('card:b', '2026-03-31', -40, 'feed')`).run();
  const body = (await (await makeApp(db).request("/api/debt")).json()) as { accounts: { account_id: string; balance: number }[] };
  expect(body.accounts.find((a) => a.account_id === "card:a")?.balance).toBe(40);
});
