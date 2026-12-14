import type { Database } from "bun:sqlite";

// An aggregator can keep reporting an account's balance while its
// transactions stop arriving — typically after the issuer replaces a card
// and the new number isn't shared with the aggregator yet. Nothing errors,
// so the gap goes unnoticed for weeks.
//
// Detection: start from the last balance on or before the account's latest
// transaction, add every transaction since, and compare with the newest
// balance. If they disagree and nothing has posted for a while, money is
// moving that we aren't seeing.

const DAY_MS = 86_400_000;
const days = (iso: string) => Date.parse(iso.slice(0, 10)) / DAY_MS;

export interface StaleFeed {
  /** Canonical account id (aliases merged into it are included). */
  account_id: string;
  label: string;
  last_txn_date: string;
  balance_as_of: string;
  balance: number;
  /** What the balance would be if no transactions were missing. */
  expected_balance: number;
}

export interface FeedHealthOpts {
  /** Account id prefix of the provider, e.g. "simplefin:". */
  prefix: string;
  /** Account ids the provider returned in the latest full sync. */
  seen: ReadonlySet<string>;
  /** Days without a transaction before a balance mismatch counts. */
  quietDays?: number;
  /** Mismatch (USD) below which the feed is considered fine. */
  toleranceUsd?: number;
}

// Cards only: every balance change on a card is a transaction. Cash and
// brokerage accounts move through sweeps, interest and position changes the
// ledger doesn't always carry as postings, which would read as false alarms.
const TYPES = ["credit"];

export function staleFeeds(db: Database, opts: FeedHealthOpts): StaleFeed[] {
  const quiet = opts.quietDays ?? 14;
  const tolerance = opts.toleranceUsd ?? 1;
  if (opts.seen.size === 0) return [];

  const accounts = db
    .query(
      `SELECT id, COALESCE(display_name_override, display_name) AS name, institution
       FROM accounts
       WHERE id LIKE ? AND merged_into IS NULL AND active = 1
         AND type IN (${TYPES.map(() => "?").join(",")})
       ORDER BY institution, name`,
    )
    .all(`${opts.prefix}%`, ...TYPES) as { id: string; name: string; institution: string }[];
  const membersOf = db.query(`SELECT id FROM accounts WHERE id = ?1 OR merged_into = ?1`);

  const out: StaleFeed[] = [];
  for (const a of accounts) {
    const ids = (membersOf.all(a.id) as { id: string }[]).map((r) => r.id);
    if (!ids.some((id) => opts.seen.has(id))) continue; // not in the feed at all
    const inList = ids.map(() => "?").join(",");

    const lastTxn = (
      db
        .query(
          `SELECT MAX(t.date) AS d FROM postings p JOIN transactions_v2 t ON t.id = p.txn_id
           WHERE p.account_id IN (${inList})`,
        )
        .get(...ids) as { d: string | null }
    ).d;
    if (lastTxn == null) continue; // balance-only account: nothing to go missing

    const latest = db
      .query(
        `SELECT as_of, expected_usd FROM balance_assertions
         WHERE account_id IN (${inList}) ORDER BY as_of DESC, source, account_id LIMIT 1`,
      )
      .get(...ids) as { as_of: string; expected_usd: number } | null;
    if (!latest || days(latest.as_of) - days(lastTxn) <= quiet) continue;

    const anchor = db
      .query(
        `SELECT as_of, expected_usd FROM balance_assertions
         WHERE account_id IN (${inList}) AND as_of <= ?
         ORDER BY as_of DESC, source, account_id LIMIT 1`,
      )
      .get(...ids, lastTxn) as { as_of: string; expected_usd: number } | null;
    if (!anchor) continue;

    const since = (
      db
        .query(
          `SELECT COALESCE(SUM(p.amount), 0) AS s FROM postings p JOIN transactions_v2 t ON t.id = p.txn_id
           WHERE p.account_id IN (${inList}) AND t.date > ?`,
        )
        .get(...ids, anchor.as_of) as { s: number }
    ).s;
    const expected = Math.round((anchor.expected_usd + since) * 100) / 100;
    if (Math.abs(latest.expected_usd - expected) < tolerance) continue;

    out.push({
      account_id: a.id,
      label: `${a.institution} · ${a.name}`,
      last_txn_date: lastTxn,
      balance_as_of: latest.as_of,
      balance: latest.expected_usd,
      expected_balance: expected,
    });
  }
  return out;
}
