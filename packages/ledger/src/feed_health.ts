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

// ---------------------------------------------------------------------------
// Refresh freshness. The provider refreshes each institution on its own
// schedule (about once a day). An account it keeps returning but stopped
// refreshing — its refresh time weeks behind the rest of its institution — is
// a dead feed, typically a card that was replaced.

const HOUR_MS = 3_600_000;

export interface InstitutionRefresh {
  institution: string;
  /** Latest provider refresh across the institution's live accounts. */
  refreshed_at: string;
  /** Rough estimate: providers refresh about every 24h. */
  next_expected_at: string;
}

export interface FrozenFeed {
  /** Canonical account id. */
  account_id: string;
  label: string;
  refreshed_at: string;
  institution_refreshed_at: string;
}

export interface Freshness {
  institutions: InstitutionRefresh[];
  frozen: FrozenFeed[];
  /** Raw account ids (in the feed) whose refresh is frozen. */
  frozen_ids: string[];
}

export interface FreshnessOpts {
  prefix: string;
  seen: ReadonlySet<string>;
  /** Lag behind the institution's latest refresh that counts as frozen. */
  frozenDays?: number;
  refreshHours?: number;
}

export function feedFreshness(db: Database, opts: FreshnessOpts): Freshness {
  const lagMs = (opts.frozenDays ?? 7) * DAY_MS;
  const everyMs = (opts.refreshHours ?? 24) * HOUR_MS;
  const rows = (
    db
      .query(
        `SELECT id, merged_into, institution, provider_refreshed_at AS r
         FROM accounts WHERE id LIKE ? AND provider_refreshed_at IS NOT NULL`,
      )
      .all(`${opts.prefix}%`) as { id: string; merged_into: string | null; institution: string; r: string }[]
  ).filter((a) => opts.seen.has(a.id));

  const latest = new Map<string, number>();
  for (const a of rows) latest.set(a.institution, Math.max(latest.get(a.institution) ?? 0, Date.parse(a.r)));

  const frozenIds = rows.filter((a) => latest.get(a.institution)! - Date.parse(a.r) > lagMs).map((a) => a.id);
  const frozenSet = new Set(frozenIds);

  // Report a canonical group only when none of its members still refresh.
  const groups = new Map<string, typeof rows>();
  for (const a of rows) {
    const k = a.merged_into ?? a.id;
    groups.set(k, [...(groups.get(k) ?? []), a]);
  }
  const nameOf = db.query(
    `SELECT COALESCE(display_name_override, display_name) AS name, institution FROM accounts WHERE id = ?`,
  );
  const frozen: FrozenFeed[] = [];
  for (const [canon, members] of groups) {
    if (!members.every((m) => frozenSet.has(m.id))) continue;
    const n = nameOf.get(canon) as { name: string; institution: string } | null;
    const newest = members.reduce((x, m) => (m.r > x.r ? m : x));
    frozen.push({
      account_id: canon,
      label: `${n?.institution ?? newest.institution} · ${n?.name ?? canon}`,
      refreshed_at: newest.r,
      institution_refreshed_at: new Date(latest.get(newest.institution)!).toISOString(),
    });
  }
  frozen.sort((a, b) => a.label.localeCompare(b.label));

  const institutions = [...latest]
    .map(([institution, t]) => ({
      institution,
      refreshed_at: new Date(t).toISOString(),
      next_expected_at: new Date(t + everyMs).toISOString(),
    }))
    .sort((a, b) => a.institution.localeCompare(b.institution));

  return { institutions, frozen, frozen_ids: frozenIds };
}
