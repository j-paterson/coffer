import { useQuery } from "@tanstack/react-query";
import { api, type InstitutionRefresh } from "../../lib/api";

const HOUR = 3_600_000;

/** "3h ago" / "in ~5h" — coarse on purpose: the aggregator's schedule is approximate. */
export function relTime(iso: string, now: number): string {
  const ms = Date.parse(iso) - now;
  const h = Math.round(Math.abs(ms) / HOUR);
  const span = h < 1 ? "<1h" : h < 48 ? `${h}h` : `${Math.round(h / 24)}d`;
  return ms <= 0 ? `${span} ago` : `in ~${span}`;
}

function nextText(i: InstitutionRefresh, now: number): string {
  return Date.parse(i.next_expected_at) <= now ? "due any time" : `next ${relTime(i.next_expected_at, now)}`;
}

/** When the bank aggregator last pulled each institution, and roughly when it
 *  will next. Syncing more often than that can't bring in anything new. */
export function BankRefreshStatus({ now = Date.now() }: { now?: number }) {
  const q = useQuery({ queryKey: ["feed-health"], queryFn: api.feedHealth });
  const inst = q.data?.institutions ?? [];
  if (inst.length === 0) return null;
  // Summary: the bank due soonest is when new data can next show up.
  const soonest = inst.reduce((a, b) => (b.next_expected_at < a.next_expected_at ? b : a));
  return (
    <details data-testid="bank-refresh-status" className="relative text-xs text-stone-500">
      <summary className="cursor-pointer select-none list-none hover:text-stone-700">
        bank data: {nextText(soonest, now)}
      </summary>
      <div className="absolute right-0 z-20 mt-1 w-72 rounded-md border border-stone-200 bg-white p-2 shadow-md">
        <div className="mb-1 text-stone-400">
          The aggregator refreshes each bank about once a day; syncing sooner finds nothing new.
        </div>
        <table className="w-full">
          <tbody>
            {inst.map((i) => (
              <tr key={i.institution}>
                <td className="py-0.5 pr-2 text-stone-700">{i.institution}</td>
                <td className="py-0.5 pr-2 whitespace-nowrap" title={new Date(i.refreshed_at).toLocaleString()}>
                  {relTime(i.refreshed_at, now)}
                </td>
                <td className="py-0.5 whitespace-nowrap" title={new Date(i.next_expected_at).toLocaleString()}>
                  {nextText(i, now)}
                </td>
              </tr>
            ))}
          </tbody>
        </table>
      </div>
    </details>
  );
}
