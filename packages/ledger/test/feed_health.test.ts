import { describe, expect, test, beforeEach } from "bun:test";
import type { Database } from "bun:sqlite";
import { resolve } from "node:path";
import { emptyDb } from "./fixtures/empty";
import { applyMigrations } from "../src/schema/migrate";
import { postTransaction } from "../src/gatekeepers/post_transaction";
import { oneSided } from "../src/gatekeepers/one_sided";
import { staleFeeds } from "../src/feed_health";

const MIGRATIONS = resolve(import.meta.dir, "../../../db/migrations");
const P = "simplefin:";
const SEEN = "2026-03-31T00:00:00Z";

let db: Database;
const account = (id: string, name: string, type = "credit", seenAt: string | null = SEEN, mergedInto: string | null = null) =>
  db.query(
    `INSERT INTO accounts (id, display_name, institution, type, mode, active, last_seen_at, merged_into)
     VALUES (?, ?, 'Northwind Bank', ?, 'live', 1, ?, ?)`,
  ).run(P + id, name, type, seenAt, mergedInto && P + mergedInto);
const balance = (id: string, asOf: string, usd: number) =>
  db.query(`INSERT INTO balance_assertions (account_id, as_of, expected_usd, source) VALUES (?, ?, ?, 'simplefin')`).run(
    P + id, asOf, usd,
  );
const txn = (id: string, date: string, amount: number) =>
  postTransaction(db, { date, description: "PURCHASE", postings: [...oneSided(P + id, amount)] });
const seen = () =>
  new Set((db.query("SELECT id FROM accounts WHERE last_seen_at = ?").all(SEEN) as { id: string }[]).map((r) => r.id));
const stale = () => staleFeeds(db, { prefix: P, seen: seen() }).map((s) => s.account_id);

beforeEach(() => {
  db = emptyDb();
  applyMigrations(db, MIGRATIONS);
});

describe("staleFeeds", () => {
  test("flags a card whose balance moved after transactions stopped", () => {
    account("card", "Rewards Card (1234)");
    balance("card", "2026-01-31", -100);
    txn("card", "2026-02-05", -40);
    balance("card", "2026-03-31", -390); // -140 explained, -250 missing
    const [s] = staleFeeds(db, { prefix: P, seen: seen() });
    expect(s).toMatchObject({
      account_id: P + "card",
      last_txn_date: "2026-02-05",
      balance_as_of: "2026-03-31",
      balance: -390,
      expected_balance: -140,
    });
  });

  test("a card that simply went unused is fine", () => {
    account("card", "Rewards Card (1234)");
    balance("card", "2026-01-31", -100);
    txn("card", "2026-02-05", -40);
    balance("card", "2026-03-31", -140);
    expect(stale()).toEqual([]);
  });

  test("recent transactions mean the feed is alive, whatever the balance", () => {
    account("card", "Rewards Card (1234)");
    balance("card", "2026-01-31", -100);
    txn("card", "2026-03-25", -40);
    balance("card", "2026-03-31", -500); // pending charges not yet posted
    expect(stale()).toEqual([]);
  });

  test("differences under the tolerance are ignored", () => {
    account("card", "Rewards Card (1234)");
    balance("card", "2026-01-31", -100);
    txn("card", "2026-02-05", -40);
    balance("card", "2026-03-31", -140.5);
    expect(stale()).toEqual([]);
  });

  test("reads transactions and balances across merged aliases", () => {
    account("orig", "Rewards Card (1234)", "credit", "2026-01-31T00:00:00Z");
    account("new", "Rewards Card (1234)", "credit", SEEN, "orig");
    balance("orig", "2026-01-31", -100);
    txn("orig", "2026-01-20", -10);
    txn("new", "2026-03-25", -40); // recent on the alias → alive
    balance("new", "2026-03-31", -900);
    expect(stale()).toEqual([]);
  });

  test("ignores accounts out of the feed, non-cards, and balance-only accounts", () => {
    account("gone", "Old Card (1111)", "credit", "2026-01-31T00:00:00Z");
    balance("gone", "2026-01-31", -100);
    txn("gone", "2026-01-05", -40);
    balance("gone", "2026-03-31", -900);
    account("chk", "Checking (2222)", "checking");
    balance("chk", "2026-01-31", 100);
    txn("chk", "2026-01-05", 40);
    balance("chk", "2026-03-31", 900);
    account("bal", "Balance Only (3333)");
    balance("bal", "2026-01-31", -100);
    balance("bal", "2026-03-31", -900);
    account("ok", "Live Card (4444)");
    balance("ok", "2026-03-31", 0);
    expect(stale()).toEqual([]);
  });
});
