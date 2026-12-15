import { describe, expect, test, beforeEach } from "bun:test";
import type { Database } from "bun:sqlite";
import { resolve } from "node:path";
import { emptyDb } from "./fixtures/empty";
import { applyMigrations } from "../src/schema/migrate";
import { feedFreshness } from "../src/feed_health";

let db: Database;
const acct = (id: string, inst: string, r: string | null, merged: string | null = null) =>
  db
    .prepare(
      `INSERT INTO accounts (id, display_name, institution, type, currency, active, mode, merged_into, provider_refreshed_at)
       VALUES (?, ?, ?, 'credit', 'USD', 1, 'live', ?, ?)`,
    )
    .run(id, `Card ${id}`, inst, merged, r);

beforeEach(() => {
  db = emptyDb();
  applyMigrations(db, resolve(import.meta.dir, "../../../db/migrations"));
});

describe("feedFreshness", () => {
  test("reports each institution's latest refresh and the next expected one", () => {
    acct("p:a", "Northwind Bank", "2026-04-10T08:00:00.000Z");
    acct("p:b", "Northwind Bank", "2026-04-10T20:00:00.000Z");
    acct("p:c", "Summit Brokerage", "2026-04-09T06:00:00.000Z");
    const f = feedFreshness(db, { prefix: "p:", seen: new Set(["p:a", "p:b", "p:c"]) });
    expect(f.institutions).toEqual([
      { institution: "Northwind Bank", refreshed_at: "2026-04-10T20:00:00.000Z", next_expected_at: "2026-04-11T20:00:00.000Z" },
      { institution: "Summit Brokerage", refreshed_at: "2026-04-09T06:00:00.000Z", next_expected_at: "2026-04-10T06:00:00.000Z" },
    ]);
    expect(f.frozen).toEqual([]);
  });

  test("flags an account whose refresh lags its institution by more than a week", () => {
    acct("p:live", "Northwind Bank", "2026-04-10T20:00:00.000Z");
    acct("p:dead", "Northwind Bank", "2026-03-01T20:00:00.000Z");
    acct("p:slow", "Northwind Bank", "2026-04-05T20:00:00.000Z"); // 5 days: fine
    const f = feedFreshness(db, { prefix: "p:", seen: new Set(["p:live", "p:dead", "p:slow"]) });
    expect(f.frozen_ids).toEqual(["p:dead"]);
    expect(f.frozen.map((x) => x.account_id)).toEqual(["p:dead"]);
    expect(f.frozen[0]!.institution_refreshed_at).toBe("2026-04-10T20:00:00.000Z");
  });

  test("a frozen alias is reported under its canonical id, unless another member is live", () => {
    acct("p:orig", "Northwind Bank", "2026-03-01T00:00:00.000Z");
    acct("p:alias", "Northwind Bank", "2026-03-02T00:00:00.000Z", "p:orig");
    acct("p:other", "Northwind Bank", "2026-04-10T00:00:00.000Z");
    acct("p:g", "Northwind Bank", "2026-03-01T00:00:00.000Z");
    acct("p:g2", "Northwind Bank", "2026-04-10T00:00:00.000Z", "p:g");
    const seen = new Set(["p:orig", "p:alias", "p:other", "p:g", "p:g2"]);
    const f = feedFreshness(db, { prefix: "p:", seen });
    expect(f.frozen.map((x) => [x.account_id, x.label, x.refreshed_at])).toEqual([
      ["p:orig", "Northwind Bank · Card p:orig", "2026-03-02T00:00:00.000Z"],
    ]);
    expect(new Set(f.frozen_ids)).toEqual(new Set(["p:orig", "p:alias", "p:g"]));
  });

  test("ignores accounts outside the feed or without a refresh time", () => {
    acct("p:live", "Northwind Bank", "2026-04-10T00:00:00.000Z");
    acct("p:gone", "Northwind Bank", "2026-01-01T00:00:00.000Z");
    acct("p:unknown", "Northwind Bank", null);
    const f = feedFreshness(db, { prefix: "p:", seen: new Set(["p:live", "p:unknown"]) });
    expect(f.frozen).toEqual([]);
    expect(f.institutions).toHaveLength(1);
  });
});
