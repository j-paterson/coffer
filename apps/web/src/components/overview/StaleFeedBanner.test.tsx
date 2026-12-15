import { afterEach, expect, test, vi } from "vitest";
import { cleanup, render, screen } from "@testing-library/react";
import { QueryClient, QueryClientProvider } from "@tanstack/react-query";
import { StaleFeedBanner } from "./StaleFeedBanner";

vi.mock("../../lib/api", async () => {
  const actual = await vi.importActual<typeof import("../../lib/api")>("../../lib/api");
  return { ...actual, api: { ...actual.api, feedHealth: vi.fn() } };
});

afterEach(cleanup);

function renderWithClient(ui: React.ReactElement) {
  const qc = new QueryClient({ defaultOptions: { queries: { retry: false } } });
  return render(<QueryClientProvider client={qc}>{ui}</QueryClientProvider>);
}

test("renders nothing when every feed is healthy", async () => {
  const { api } = await import("../../lib/api");
  (api.feedHealth as ReturnType<typeof vi.fn>).mockResolvedValue({ stale: [] });
  const { container } = renderWithClient(<StaleFeedBanner />);
  await new Promise((r) => setTimeout(r, 0));
  expect(container.innerHTML).toBe("");
});

test("lists each card with missing transactions", async () => {
  const { api } = await import("../../lib/api");
  (api.feedHealth as ReturnType<typeof vi.fn>).mockResolvedValue({
    stale: [
      {
        account_id: "simplefin:card",
        label: "Northwind Bank · Rewards Card (1234)",
        last_txn_date: "2026-02-05",
        balance_as_of: "2026-03-31",
        balance: -390,
        expected_balance: -140,
      },
    ],
  });
  renderWithClient(<StaleFeedBanner />);
  expect(await screen.findByText(/missing for 1 card/)).toBeTruthy();
  expect(screen.getByText("Northwind Bank · Rewards Card (1234)")).toBeTruthy();
  expect(screen.getByText(/Nothing has posted since 2026-02-05/)).toBeTruthy();
});

test("lists accounts the aggregator stopped refreshing", async () => {
  const { api } = await import("../../lib/api");
  (api.feedHealth as ReturnType<typeof vi.fn>).mockResolvedValue({
    stale: [],
    frozen: [
      {
        account_id: "simplefin:old",
        label: "Northwind Bank · Travel Card (1111)",
        refreshed_at: "2026-02-01T12:00:00.000Z",
        institution_refreshed_at: "2026-03-30T12:00:00.000Z",
      },
    ],
    institutions: [],
  });
  renderWithClient(<StaleFeedBanner />);
  const el = await screen.findByTestId("frozen-feeds");
  expect(el.textContent).toContain("1 account stopped updating");
  expect(el.textContent).toContain("Travel Card (1111)");
  expect(el.textContent).toContain("replaced");
});
