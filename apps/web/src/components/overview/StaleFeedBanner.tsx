import { useQuery } from "@tanstack/react-query";
import { api } from "../../lib/api";
import { usePrivateFormat } from "../../lib/privacy";

/** Cards whose balance keeps updating while transactions stopped arriving —
 *  usually a replaced card the aggregator hasn't been given access to.
 *  Informational: the fix happens at the bank / aggregator. */
export function StaleFeedBanner() {
  const { amount } = usePrivateFormat();
  const q = useQuery({ queryKey: ["feed-health"], queryFn: api.feedHealth });
  const stale = q.data?.stale ?? [];
  if (stale.length === 0) return null;
  return (
    <div data-testid="stale-feed-banner" className="mb-3 rounded-md border border-rose-200 bg-rose-50 px-3 py-2 text-xs text-rose-900">
      <div className="font-medium">
        Transactions look like they're missing for {stale.length === 1 ? "1 card" : `${stale.length} cards`}
      </div>
      <ul className="mt-1 space-y-0.5">
        {stale.map((s) => (
          <li key={s.account_id}>
            <span className="font-medium">{s.label}</span>: the balance on {s.balance_as_of} is{" "}
            {amount(s.balance, { cents: true })}, but the transactions received only account for{" "}
            {amount(s.expected_balance, { cents: true })}. Nothing has posted since {s.last_txn_date}.
          </li>
        ))}
      </ul>
      <div className="mt-1 text-rose-800/80">
        If the card was replaced, allow the new card in your bank's data-sharing settings and in the aggregator,
        then sync. The new card shows up as a merge suggestion once it reports.
      </div>
    </div>
  );
}
