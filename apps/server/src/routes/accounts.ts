/** Accounts listing with balances derived from double-entry postings.
 *
 * Equivalent to /api/accounts but reads `latest_balance` as the cumulative
 * sum of postings through today, rather than the most recent `balances`
 * row. Matches the net-worth v2 endpoint so everything the UI reads from
 * v2 is consistent with the postings ledger.
 *
 * Holdings still come from the v1 holdings table — that's orthogonal to
 * the double-entry refactor and doesn't need porting.
 */

import { Hono } from "hono";
import type { Ctx } from "../ctx";
import { computeViewGroups, membersOfViewGroup } from "../lib/viewGroups";
import { addDays, todayISO, buildCurrentCohortCte, buildCohortSessionsCte, COHORT_JOIN, walkSeveralCanonicals, breakdownByDate } from "@coffer/ledger/walker";
import type { Account, Holding } from "../../../../packages/shared/types";
import { runOperations, type Operation } from "@coffer/ledger/runner";
import { applyRelinkPlan, feedFreshness, latestFeed, planRelink, staleFeeds, type RelinkPlan } from "@coffer/ledger";
import { mkdirSync } from "node:fs";
import { dirname, join } from "node:path";
import { tmpdir } from "node:os";
import {
  ACCOUNT_CATEGORIES,
  categoryMeta,
  signedBalance,
  isLiabilityType,
  type AccountCategory,
} from "../../../../packages/shared/accountCategory";

const ACCOUNT_CATEGORY_IDS = new Set(ACCOUNT_CATEGORIES.map((c) => c.id));

const route = new Hono();

route.get("/", (c) => {
  // Only show canonical accounts in the listing — merged aliases are
  // hidden from the user but their postings still roll up. Inactive
  // canonicals are excluded: their historical postings lack a current
  // anchor and would appear as phantom balances.
  const ctx = c.get("ctx") as Ctx;
  const accounts = ctx.db
    .prepare(
      `
      SELECT id, display_name, display_name_override, institution,
             type, currency, active, mode
      FROM accounts
      WHERE id NOT LIKE 'equity:%' AND merged_into IS NULL AND active = 1
      ORDER BY mode ASC, institution, display_name
      `,
    )
    .all() as Array<Account>;
  if (accounts.length === 0) return c.json([]);

  const ids = accounts.map((a) => a.id);
  const placeholders = ids.map(() => "?").join(",");

  // Unified walk: per canonical, pick max(postings-cumulative, MTM-sum)
  // evaluated at today. Same walker the series endpoint uses — single
  // source of truth for every account's current balance.
  const today = todayISO();
  const walked = walkSeveralCanonicals(ctx, ids, undefined, today);
  const balanceById = new Map<string, { balance: number; as_of: string | null }>();
  for (const id of ids) {
    const series = walked.get(id);
    if (!series || series.size === 0) {
      balanceById.set(id, { balance: 0, as_of: null });
      continue;
    }
    let bestDate: string | null = null;
    for (const d of series.keys()) {
      if (d > today) continue;
      if (!bestDate || d > bestDate) bestDate = d;
    }
    balanceById.set(id, {
      balance: bestDate ? (series.get(bestDate) ?? 0) : 0,
      as_of: bestDate,
    });
  }

  // v2 positions: each (account, chain, contract, symbol) has stable
  // identity. Cohort CTE scopes each canonical account to its latest
  // sync (as_of, source) pair — disposed positions are naturally absent
  // from the cohort, no zero-row writes needed. See lib/cohort.ts.
  //
  // After cohort filtering, dedupe contract-empty siblings per
  // (canonical, chain, symbol) — legacy v1-backfilled rows that lack
  // on-chain identity get dropped when a contract-populated row exists.
  const holdings = ctx.db
    .prepare(
      `
      WITH ${buildCurrentCohortCte(ctx)},
      deduped AS (
        SELECT
          COALESCE(a.merged_into, p.account_id) AS canonical,
          p.symbol, p.chain, p.contract_address, p.asset_class,
          ps.quantity, ps.value_usd, ps.as_of, ps.source,
          ROW_NUMBER() OVER (
            PARTITION BY COALESCE(a.merged_into, p.account_id), p.chain, p.symbol
            ORDER BY
              CASE WHEN p.contract_address = '' THEN 1 ELSE 0 END
          ) AS dedup_rn
        FROM positions p
        JOIN position_snapshots ps ON ps.position_id = p.id
        JOIN accounts a ON a.id = p.account_id
        ${COHORT_JOIN}
        WHERE COALESCE(a.merged_into, p.account_id) IN (${placeholders})
      )
      SELECT canonical, symbol, asset_class, quantity, value_usd, as_of,
             chain, contract_address, source
      FROM deduped
      WHERE dedup_rn = 1 AND value_usd > 0
      ORDER BY canonical, value_usd DESC
      `,
    )
    .all(...ids) as Array<
      Holding & {
        canonical: string;
        chain: string;
        contract_address: string;
        source: string;
      }
    >;
  // Same-symbol on different chains/contracts under one canonical account
  // are kept SEPARATE — they're distinct on-chain positions. The dropdown
  // labels them by symbol (with chain qualifier where helpful).
  const holdingsByAccount = new Map<string, Holding[]>();
  for (const h of holdings) {
    const { canonical, chain, contract_address, source, ...rest } = h;
    const label = chain ? `${rest.symbol} (${chain})` : rest.symbol;
    const display: Holding = { ...rest, symbol: label };
    if (!holdingsByAccount.has(canonical))
      holdingsByAccount.set(canonical, []);
    holdingsByAccount.get(canonical)!.push(display);
  }

  for (const a of accounts) {
    const hs = holdingsByAccount.get(a.id);
    if (hs && hs.length > 0) {
      a.holdings = hs.sort((x, y) => y.value_usd - x.value_usd);
    }
    const w = balanceById.get(a.id);
    a.latest_balance = w?.balance ?? 0;
    a.latest_as_of = w?.as_of ?? null;
    a.latest_source = "unified-walk";
  }

  // Apply the view-group layer: collapse multi-chain Zerion accounts at
  // the same address into one logical "wallet" row. Members keep their
  // own canonical_id in the data layer; this is a derived presentation.
  const viewGroups = computeViewGroups(ctx);
  const groupedByVG = new Map<string, Account[]>();
  for (const a of accounts) {
    const vg = viewGroups.get(a.id);
    const key = vg?.view_group_id ?? a.id;
    if (!groupedByVG.has(key)) groupedByVG.set(key, []);
    groupedByVG.get(key)!.push(a);
  }
  const collapsed: Account[] = [];
  for (const [vgKey, members] of groupedByVG) {
    if (members.length === 1) {
      collapsed.push(members[0]);
      continue;
    }
    // Multi-chain wallet bundle: synthesize one row.
    const vg = viewGroups.get(members[0].id)!;
    const total = members.reduce((s, m) => s + (m.latest_balance ?? 0), 0);
    const latestAsOf = members
      .map((m) => m.latest_as_of)
      .filter(Boolean)
      .sort()
      .pop() ?? null;
    const allHoldings = members.flatMap((m) => m.holdings ?? []);
    allHoldings.sort((x, y) => y.value_usd - x.value_usd);
    collapsed.push({
      ...members[0],
      id: vgKey,
      display_name: vg.view_group_label,
      display_name_override: null,
      latest_balance: total,
      latest_as_of: latestAsOf,
      holdings: allHoldings,
    });
  }

  collapsed.sort((x, y) => {
    if (x.active !== y.active) return y.active - x.active;
    if (x.mode !== y.mode) return x.mode.localeCompare(y.mode);
    const xb = x.latest_balance ?? 0;
    const yb = y.latest_balance ?? 0;
    if (xb !== yb) return yb - xb;
    return (x.institution ?? "").localeCompare(y.institution ?? "");
  });

  return c.json(collapsed);
});

// Per-account daily history. Walks postings + assertions for the
// canonical account (rolling up any aliases); per-symbol holdings come
// from v2 position_snapshots with source-priority resolution per
// (position, date) so backfill data only fills gaps where no live
// observation exists.
// ── Reconnected-account relinking ────────────────────────────────────────
// Reconnecting an institution at SimpleFIN mints new account ids. GET shows
// what would be merged; POST (a user click) backs the DB up, then merges.
const RELINK_PREFIX = "simplefin:";

/** Accounts in the latest sync, minus ones the provider keeps returning but
 *  stopped refreshing: a replaced card's old id lingers in the feed, and
 *  counting it as live would stop it pairing with its replacement. */
function liveFeed(ctx: Ctx): Set<string> {
  const seen = latestFeed(ctx.db, RELINK_PREFIX);
  const { frozen_ids } = feedFreshness(ctx.db, { prefix: RELINK_PREFIX, seen });
  for (const id of frozen_ids) seen.delete(id);
  return seen;
}

function relinkPlan(ctx: Ctx, only?: ReadonlySet<string>): RelinkPlan {
  const seen = liveFeed(ctx);
  if (seen.size === 0) return { pairs: [], ambiguous: [] };
  return planRelink(ctx.db, { prefix: RELINK_PREFIX, seen, only });
}

/** Consistent copy of the live DB (VACUUM INTO) next to it in backups/. */
export function backupDb(ctx: Ctx, label: string): string {
  const file = ctx.db.filename;
  const dir = file && file !== ":memory:" ? join(dirname(file), "backups") : join(tmpdir(), "coffer-backups");
  mkdirSync(dir, { recursive: true });
  const stamp = new Date().toISOString().replace(/[:.]/g, "-");
  const path = join(dir, `finance-${label}-${stamp}.sqlite`);
  ctx.db.query("VACUUM INTO ?").run(path);
  return path;
}

route.get("/relink", (c) => c.json(relinkPlan(c.get("ctx") as Ctx)));

// Feed health, read-only:
// - stale: cards still reporting a balance whose transactions stopped
//   arriving (usually a replaced card the aggregator can't see yet);
// - frozen: accounts the aggregator returns but stopped refreshing;
// - institutions: when each was last refreshed, and roughly when next.
route.get("/feed-health", (c) => {
  const ctx = c.get("ctx") as Ctx;
  const seen = latestFeed(ctx.db, RELINK_PREFIX);
  const { institutions, frozen, frozen_ids } = feedFreshness(ctx.db, { prefix: RELINK_PREFIX, seen });
  for (const id of frozen_ids) seen.delete(id);
  return c.json({ stale: staleFeeds(ctx.db, { prefix: RELINK_PREFIX, seen }), frozen, institutions });
});

route.post("/relink", async (c) => {
  const ctx = c.get("ctx") as Ctx;
  // Merge exactly what the user reviewed: the same pairs and the same number
  // of deletions. A sync in between may have changed the plan.
  const body = await c.req
    .json<{ aliases?: string[]; expected_removed?: number }>()
    .catch(() => ({ aliases: undefined, expected_removed: undefined }));
  const reviewed = new Set(body.aliases ?? []);
  if (reviewed.size === 0 || typeof body.expected_removed !== "number") {
    return c.json({ error: "aliases and expected_removed required" }, 400);
  }
  const { pairs } = relinkPlan(ctx, reviewed);
  const removing = pairs.reduce((a, p) => a + p.duplicates.length, 0);
  if (pairs.length !== reviewed.size || removing !== body.expected_removed) {
    return c.json({ error: "the merge plan changed since you reviewed it — review again" }, 409);
  }
  let backup: string;
  try {
    backup = backupDb(ctx, "pre-relink");
  } catch (e) {
    return c.json({ error: `backup failed, nothing changed: ${(e as Error).message}` }, 500);
  }
  applyRelinkPlan(ctx.db, { pairs, ambiguous: [] }, ctx.today);
  return c.json({
    backup,
    merged: pairs.map((p) => ({ canonical: p.canonical, alias: p.alias, removed: p.duplicates.length })),
  });
});

route.get("/:id/holdings-history", (c) => {
  const id = c.req.param("id");
  // days=0 (or omitted with explicit ?days=all) returns full history.
  // Per-account chart should match what the net-worth chart aggregates,
  // which means honoring data back to the account's earliest signal.
  const daysParam = c.req.query("days") ?? "all";
  const daysNum = daysParam === "all" ? 0 : Number(daysParam);
  const windowStart =
    daysNum > 0 ? addDays(todayISO(), -daysNum) : undefined;

  const ctx = c.get("ctx") as Ctx;
  const groupMembers = membersOfViewGroup(ctx, id);
  const canonicals = groupMembers.length > 0 ? groupMembers : [id];
  const seriesByCanon = walkSeveralCanonicals(ctx, canonicals, windowStart);
  const series = new Map<string, number>();
  for (const m of seriesByCanon.values()) {
    for (const [d, v] of m) series.set(d, (series.get(d) ?? 0) + v);
  }

  // Alias ids for ALL canonicals in the group (including the canonicals
  // themselves), so positions on any member roll up to the group.
  const idPlaceholders = canonicals.map(() => "?").join(",");
  const aliases = ctx.db
    .prepare(
      `SELECT id FROM accounts
       WHERE id IN (${idPlaceholders}) OR merged_into IN (${idPlaceholders})`,
    )
    .all(...canonicals, ...canonicals) as Array<{ id: string }>;
  const aliasIds = aliases.map((a) => a.id);
  const placeholders = aliasIds.map(() => "?").join(",");

  // For each sync session in the cohort (one per canonical per sync date,
  // best source tie-break within a day), emit every snapshot that actually
  // matches (as_of, source). Disposed positions are naturally absent from
  // later sessions; stale backfill rows on dates the canonical wasn't
  // synced don't match any session and get filtered out. See lib/cohort.ts.
  const holdings = aliasIds.length
    ? (ctx.db
        .prepare(
          `
          WITH ${buildCohortSessionsCte(ctx)}
          SELECT ps.as_of, p.symbol, p.chain, ps.value_usd
          FROM positions p
          JOIN accounts a ON a.id = p.account_id
          JOIN position_snapshots ps ON ps.position_id = p.id
          JOIN cohort_sessions cs
            ON cs.canonical_account = COALESCE(a.merged_into, p.account_id)
           AND cs.as_of  = ps.as_of
           AND cs.source = ps.source
          WHERE p.account_id IN (${placeholders})
            ${windowStart ? "AND ps.as_of >= ?" : ""}
            AND ps.value_usd > 0
          `,
        )
        .all(
          ...aliasIds,
          ...(windowStart ? [windowStart] : []),
        ) as Array<{
          as_of: string;
          symbol: string;
          chain: string;
          value_usd: number;
        }>)
    : [];

  const holdingsByDate = new Map<
    string,
    { symbol: string; value_usd: number }[]
  >();
  for (const h of holdings) {
    if (!holdingsByDate.has(h.as_of)) holdingsByDate.set(h.as_of, []);
    const label = h.chain ? `${h.symbol} (${h.chain})` : h.symbol;
    holdingsByDate.get(h.as_of)!.push({ symbol: label, value_usd: h.value_usd });
  }

  const allDates = new Set<string>([
    ...series.keys(),
    ...holdingsByDate.keys(),
  ]);
  const snapshots = [...allDates]
    .map((as_of) => {
      const symbols = holdingsByDate.get(as_of) ?? [];
      const total = series.get(as_of) ??
        symbols.reduce((s, h) => s + h.value_usd, 0);
      return { as_of, total, holdings: symbols };
    })
    .sort((a, b) => a.as_of.localeCompare(b.as_of));

  return c.json({ snapshots });
});

// Combined daily history across every chain of one wallet address.
route.get("/wallets/:address/history", (c) => {
  const addr = c.req.param("address").toLowerCase();
  const daysParam = c.req.query("days") ?? "all";
  const daysNum = daysParam === "all" ? 0 : Number(daysParam);
  const windowStart =
    daysNum > 0 ? addDays(todayISO(), -daysNum) : undefined;
  const ctx = c.get("ctx") as Ctx;

  // Find every active account whose id ends with `:<addr>` (zerion per-chain).
  const ids = (ctx.db
    .prepare(
      `SELECT id FROM accounts
       WHERE active = 1 AND id LIKE 'zerion:%' AND lower(id) LIKE ?`,
    )
    .all(`zerion:%:${addr}`) as Array<{ id: string }>).map((r) => r.id);
  if (ids.length === 0) return c.json({ snapshots: [] });

  // Map to canonicals (some may be merged elsewhere).
  const rows = ctx.db
    .prepare(
      `SELECT COALESCE(merged_into, id) AS canonical
       FROM accounts WHERE id IN (${ids.map(() => "?").join(",")})`,
    )
    .all(...ids) as Array<{ canonical: string }>;
  const canonicals = [...new Set(rows.map((r) => r.canonical))];
  const seriesByCanon = walkSeveralCanonicals(ctx, canonicals, windowStart);

  // Per-symbol breakdown across every alias under those canonicals.
  // Previously pulled from the v1 `holdings` table which only covered
  // ~1 year — that was the grey tail on the chart. Now reads
  // position_snapshots with source-priority dedup so breakdowns go back
  // as far as alchemy-history reaches (often to 2017).
  const allAliasRows = ctx.db
    .prepare(
      `SELECT id FROM accounts
       WHERE id IN (${canonicals.map(() => "?").join(",")})
          OR merged_into IN (${canonicals.map(() => "?").join(",")})`,
    )
    .all(...canonicals, ...canonicals) as Array<{ id: string }>;
  const allAliases = allAliasRows.map((r) => r.id);
  const allDates = new Set<string>();
  for (const m of seriesByCanon.values()) for (const d of m.keys()) allDates.add(d);
  const holdingsByDate = breakdownByDate(ctx, allAliases, [...allDates]);

  const snapshots = [...allDates]
    .sort()
    .map((as_of) => {
      let total = 0;
      let hadSeries = false;
      for (const series of seriesByCanon.values()) {
        const v = series.get(as_of);
        if (v != null) {
          total += v;
          hadSeries = true;
        }
      }
      const symbols = holdingsByDate.get(as_of) ?? [];
      // Fall back to summing per-symbol holdings when the posting walker
      // has no data point for this date (or clamped to zero with no
      // anchor) — Zerion's per-symbol values are mark-to-market truth.
      if (!hadSeries || total === 0) {
        total = symbols.reduce((s, h) => s + h.value_usd, 0);
      }
      // If the walker knows a total but we have no per-token breakdown
      // for this date (wallet held DeFi/LPs Alchemy can't enumerate, or
      // pre-dates our on-chain history), surface the gap as a single
      // "Unidentified" slice rather than a blank stack. Keeps the chart
      // from showing a grey tail where we actually do know the total.
      const symbolsTotal = symbols.reduce((s, h) => s + h.value_usd, 0);
      const gap = total - symbolsTotal;
      const out =
        symbols.length === 0 && total > 0
          ? [{ symbol: "Unidentified", value_usd: total }]
          : gap > 1
            ? [...symbols, { symbol: "Unidentified", value_usd: gap }]
            : symbols;
      return { as_of, total, holdings: out };
    });

  return c.json({ snapshots });
});

// Combined daily history across every crypto sub-account at one
// institution (Coinbase, Kraken, etc.).
route.get("/bundle/:institution/history", (c) => {
  const inst = c.req.param("institution");
  const daysParam = c.req.query("days") ?? "all";
  const daysNum = daysParam === "all" ? 0 : Number(daysParam);
  const windowStart =
    daysNum > 0 ? addDays(todayISO(), -daysNum) : undefined;
  const ctx = c.get("ctx") as Ctx;

  const accts = ctx.db
    .prepare(
      `SELECT id, COALESCE(merged_into, id) AS canonical
       FROM accounts
       WHERE active = 1 AND mode = 'live' AND type = 'crypto'
         AND institution = ?`,
    )
    .all(inst) as Array<{ id: string; canonical: string }>;
  if (accts.length === 0) return c.json({ snapshots: [] });

  const canonicals = [...new Set(accts.map((a) => a.canonical))];
  const seriesByCanon = walkSeveralCanonicals(ctx, canonicals, windowStart);

  const allAliasRows = ctx.db
    .prepare(
      `SELECT id FROM accounts
       WHERE id IN (${canonicals.map(() => "?").join(",")})
          OR merged_into IN (${canonicals.map(() => "?").join(",")})`,
    )
    .all(...canonicals, ...canonicals) as Array<{ id: string }>;
  const allAliases = allAliasRows.map((r) => r.id);
  const allDates = new Set<string>();
  for (const m of seriesByCanon.values()) for (const d of m.keys()) allDates.add(d);
  const holdingsByDate = breakdownByDate(ctx, allAliases, [...allDates]);

  const snapshots = [...allDates].sort().map((as_of) => {
    let total = 0;
    let hadSeries = false;
    for (const series of seriesByCanon.values()) {
      const v = series.get(as_of);
      if (v != null) {
        total += v;
        hadSeries = true;
      }
    }
    const symbols = holdingsByDate.get(as_of) ?? [];
    if (!hadSeries || total === 0) {
      total = symbols.reduce((s, h) => s + h.value_usd, 0);
    }
    // Same "Unidentified" gap-fill as the per-wallet endpoint: if the
    // walker knows a total the per-token breakdown doesn't account for,
    // surface the gap as a labeled slice rather than leaving the chart
    // with a grey band.
    const symbolsTotal = symbols.reduce((s, h) => s + h.value_usd, 0);
    const gap = total - symbolsTotal;
    const out =
      symbols.length === 0 && total > 0
        ? [{ symbol: "Unidentified", value_usd: total }]
        : gap > 1
          ? [...symbols, { symbol: "Unidentified", value_usd: gap }]
          : symbols;
    return { as_of, total, holdings: out };
  });

  return c.json({ snapshots });
});

// GET /api/accounts/wallets/:address/composition?date=YYYY-MM-DD
//
// For a multi-chain Zerion wallet at one address: at the given date,
// return the wallet's authoritative total (from zerion-chart assertions
// on-or-before the date), the sum of direct-token value (from
// alchemy-history snapshots), the residual (= total − direct), and the
// per-token breakdown. Positive residual = DeFi/LP value Alchemy can't
// enumerate. Negative residual is flagged: Zerion filtered something
// as spam; Alchemy is probably right.
route.get("/wallets/:address/composition", (c) => {
  const address = c.req.param("address").toLowerCase();
  const date = c.req.query("date") ?? todayISO();
  if (!/^\d{4}-\d{2}-\d{2}$/.test(date)) {
    return c.json({ error: "invalid date" }, 400);
  }
  const ctx = c.get("ctx") as Ctx;

  // All Zerion canonicals at this address (one per chain).
  const chains = ctx.db
    .prepare(
      `SELECT id, institution FROM accounts
       WHERE id LIKE 'zerion:%' AND active = 1
         AND LOWER(id) LIKE ?`,
    )
    .all(`zerion:%:${address}`) as Array<{ id: string; institution: string }>;

  const perChain: Array<{
    account_id: string;
    chain: string;
    zerion_total: number;
    zerion_anchor_date: string | null;
    alchemy_sum: number;
    residual: number;
    flag: "alchemy_exceeds_zerion" | null;
    positions: Array<{
      symbol: string;
      chain: string;
      contract_address: string;
      quantity: number;
      value_usd: number;
      as_of: string;
    }>;
  }> = [];

  for (const c0 of chains) {
    const [, chainName] = c0.id.split(":");

    // Latest zerion-chart assertion at-or-before date.
    const zRow = ctx.db
      .prepare(
        `SELECT as_of, expected_usd FROM balance_assertions
         WHERE account_id = ? AND source = 'zerion-chart' AND as_of <= ?
         ORDER BY as_of DESC LIMIT 1`,
      )
      .get(c0.id, date) as { as_of: string; expected_usd: number } | undefined;

    // Latest alchemy-history snapshot per position at-or-before date.
    const snaps = ctx.db
      .prepare(
        `SELECT p.symbol, p.chain, p.contract_address,
                ps.quantity, ps.value_usd, ps.as_of
         FROM positions p
         JOIN position_snapshots ps ON ps.position_id = p.id
         WHERE p.account_id = ? AND ps.source = 'alchemy-history'
           AND ps.as_of = (
             SELECT MAX(as_of) FROM position_snapshots
             WHERE position_id = p.id AND source = 'alchemy-history'
               AND as_of <= ?
           )
         ORDER BY ps.value_usd DESC`,
      )
      .all(c0.id, date) as Array<{
        symbol: string;
        chain: string;
        contract_address: string;
        quantity: number;
        value_usd: number;
        as_of: string;
      }>;

    const positions = snaps.filter((s) => s.value_usd > 0);
    const alchemy_sum = positions.reduce((s, p) => s + p.value_usd, 0);
    const zerion_total = zRow?.expected_usd ?? 0;
    const residual = zerion_total - alchemy_sum;
    const flag: "alchemy_exceeds_zerion" | null =
      residual < -50 ? "alchemy_exceeds_zerion" : null;

    perChain.push({
      account_id: c0.id,
      chain: chainName ?? "",
      zerion_total,
      zerion_anchor_date: zRow?.as_of ?? null,
      alchemy_sum,
      residual,
      flag,
      positions,
    });
  }

  const totals = perChain.reduce(
    (acc, r) => ({
      zerion_total: acc.zerion_total + r.zerion_total,
      alchemy_sum: acc.alchemy_sum + r.alchemy_sum,
      residual: acc.residual + r.residual,
    }),
    { zerion_total: 0, alchemy_sum: 0, residual: 0 },
  );

  return c.json({ address, date, per_chain: perChain, totals });
});

// PATCH /api/accounts/:id — update display_name_override.
//
// `wallet-group:<addr>` is a synthetic id from the view-group layer —
// there's no row in `accounts` to update. Fan out to every per-chain
// member, writing "<name> · <Institution>" so computeViewGroups strips
// the chain suffix and reflects the new label on the bundle.
route.patch("/:id", async (c) => {
  const id = c.req.param("id");
  const body = await c.req.json<{ display_name_override?: string | null; active?: number }>();
  const value =
    body.display_name_override == null
      ? null
      : body.display_name_override.trim() || null;
  const ctx = c.get("ctx") as Ctx;

  if (id.startsWith("wallet-group:")) {
    const members = ctx.db
      .prepare(
        `SELECT id, institution FROM accounts
         WHERE active = 1 AND id LIKE ? COLLATE NOCASE`,
      )
      .all(`zerion:%:${id.slice("wallet-group:".length)}`) as Array<{
        id: string;
        institution: string;
      }>;
    if (members.length === 0)
      return c.json({ error: "wallet group has no members" }, 404);
    const stmt = ctx.db.prepare(
      "UPDATE accounts SET display_name_override = ? WHERE id = ?",
    );
    for (const m of members) {
      const perChain = value == null ? null : `${value} · ${m.institution}`;
      stmt.run(perChain, m.id);
    }
    return c.json({ id, display_name_override: value });
  }

  if (typeof body.active === "number") {
    const acct = ctx.db
      .prepare("SELECT mode FROM accounts WHERE id = ?")
      .get(id) as { mode: string } | undefined;
    if (!acct) return c.json({ error: "account not found" }, 404);
    if (acct.mode !== "manual")
      return c.json({ error: "provider accounts cannot be archived here" }, 409);
    ctx.db
      .prepare("UPDATE accounts SET active = ? WHERE id = ?")
      .run(body.active ? 1 : 0, id);
    return c.json({ id, active: body.active ? 1 : 0 });
  }
  const result = ctx.db
    .prepare("UPDATE accounts SET display_name_override = ? WHERE id = ?")
    .run(value, id);
  if (result.changes === 0) return c.json({ error: "account not found" }, 404);
  return c.json({ id, display_name_override: value });
});

// --- Manual account management -------------------------------------------

async function* toOps(ops: Operation[]): AsyncIterable<Operation> {
  for (const op of ops) yield op;
}

function slugify(name: string): string {
  return name.toLowerCase().replace(/[^a-z0-9]+/g, "-").replace(/^-+|-+$/g, "") || "account";
}

/** Generate a unique `manual:<slug>` id. */
function manualId(db: import("bun:sqlite").Database, name: string): string {
  const base = `manual:${slugify(name)}`;
  let id = base;
  let n = 2;
  while (db.prepare("SELECT 1 FROM accounts WHERE id = ?").get(id)) {
    id = `${base}-${n++}`;
  }
  return id;
}

const ISO_DATE = /^\d{4}-\d{2}-\d{2}$/;

route.post("/", async (c) => {
  const ctx = c.get("ctx") as Ctx;
  const body = await c.req.json<{
    display_name?: string;
    category?: string;
    institution?: string;
    balance?: unknown;
    as_of?: string;
    currency?: string;
  }>();

  const name = (body.display_name ?? "").trim();
  const category = body.category as AccountCategory;
  const balance = Number(body.balance);
  const as_of = body.as_of ?? ctx.today;

  if (!name) return c.json({ error: "display_name is required" }, 400);
  if (!ACCOUNT_CATEGORY_IDS.has(category)) return c.json({ error: "invalid category" }, 400);
  if (!Number.isFinite(balance)) return c.json({ error: "balance must be a number" }, 400);
  if (!ISO_DATE.test(as_of)) return c.json({ error: "as_of must be YYYY-MM-DD" }, 400);

  const meta = categoryMeta(category);
  const id = manualId(ctx.db, name);
  await runOperations(
    ctx.db,
    toOps([
      {
        kind: "account_discovery",
        draft: {
          id,
          display_name: name,
          institution: (body.institution ?? "").trim() || "Manual",
          type: meta.type,
          currency: body.currency ?? "USD",
          mode: "manual",
        },
      },
      {
        kind: "assertion",
        draft: {
          account_id: id,
          as_of,
          expected_usd: signedBalance(category, balance),
          source: "manual",
          source_file: "manual-entry",
        },
      },
    ]),
  );

  const acct = ctx.db
    .prepare("SELECT id, display_name, institution, type, currency, active, mode FROM accounts WHERE id = ?")
    .get(id);
  return c.json(acct);
});

route.post("/:id/balance", async (c) => {
  const ctx = c.get("ctx") as Ctx;
  const id = c.req.param("id");
  const body = await c.req.json<{ balance?: unknown; as_of?: string }>();
  const balance = Number(body.balance);
  const as_of = body.as_of ?? ctx.today;

  const acct = ctx.db
    .prepare("SELECT type, mode FROM accounts WHERE id = ?")
    .get(id) as { type: string; mode: string } | undefined;
  if (!acct) return c.json({ error: "account not found" }, 404);
  if (acct.mode !== "manual")
    return c.json({ error: "provider accounts are managed by their sync" }, 409);
  if (!Number.isFinite(balance)) return c.json({ error: "balance must be a number" }, 400);
  if (!ISO_DATE.test(as_of)) return c.json({ error: "as_of must be YYYY-MM-DD" }, 400);

  const signed = isLiabilityType(acct.type) ? -Math.abs(balance) : Math.abs(balance);
  await runOperations(
    ctx.db,
    toOps([
      {
        kind: "assertion",
        draft: { account_id: id, as_of, expected_usd: signed, source: "manual", source_file: "manual-entry" },
      },
    ]),
  );
  return c.json({ id, as_of, expected_usd: signed });
});

route.delete("/:id", (c) => {
  const ctx = c.get("ctx") as Ctx;
  const id = c.req.param("id");
  const acct = ctx.db.prepare("SELECT mode FROM accounts WHERE id = ?").get(id) as
    | { mode: string }
    | undefined;
  if (!acct) return c.json({ error: "account not found" }, 404);
  if (acct.mode !== "manual")
    return c.json({ error: "provider accounts cannot be deleted here" }, 409);
  ctx.db.prepare("DELETE FROM reconciliation_notes WHERE account_id = ?").run(id);
  ctx.db.prepare("DELETE FROM balance_assertions WHERE account_id = ?").run(id);
  ctx.db.prepare("DELETE FROM accounts WHERE id = ?").run(id);
  return c.json({ ok: true });
});

export default route;
