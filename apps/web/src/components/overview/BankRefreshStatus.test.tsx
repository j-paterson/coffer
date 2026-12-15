import { afterEach, expect, test, vi } from "vitest";
import { cleanup, render, screen } from "@testing-library/react";
import { QueryClient, QueryClientProvider } from "@tanstack/react-query";
import { BankRefreshStatus, relTime } from "./BankRefreshStatus";

vi.mock("../../lib/api", async () => {
  const actual = await vi.importActual<typeof import("../../lib/api")>("../../lib/api");
  return { ...actual, api: { ...actual.api, feedHealth: vi.fn() } };
});

afterEach(cleanup);

const NOW = Date.parse("2026-04-10T12:00:00.000Z");
const renderIt = () => {
  const qc = new QueryClient({ defaultOptions: { queries: { retry: false } } });
  return render(
    <QueryClientProvider client={qc}>
      <BankRefreshStatus now={NOW} />
    </QueryClientProvider>,
  );
};

test("relTime is coarse and directional", () => {
  expect(relTime("2026-04-10T09:00:00.000Z", NOW)).toBe("3h ago");
  expect(relTime("2026-04-10T17:00:00.000Z", NOW)).toBe("in ~5h");
  expect(relTime("2026-04-10T11:50:00.000Z", NOW)).toBe("<1h ago");
  expect(relTime("2026-04-05T12:00:00.000Z", NOW)).toBe("5d ago");
});

test("renders nothing without refresh data", async () => {
  const { api } = await import("../../lib/api");
  (api.feedHealth as ReturnType<typeof vi.fn>).mockResolvedValue({ stale: [] });
  const { container } = renderIt();
  await new Promise((r) => setTimeout(r, 0));
  expect(container.innerHTML).toBe("");
});

test("summarises the soonest expected refresh and lists every bank", async () => {
  const { api } = await import("../../lib/api");
  (api.feedHealth as ReturnType<typeof vi.fn>).mockResolvedValue({
    stale: [],
    institutions: [
      { institution: "Northwind Bank", refreshed_at: "2026-04-10T02:00:00.000Z", next_expected_at: "2026-04-11T02:00:00.000Z" },
      { institution: "Summit Brokerage", refreshed_at: "2026-04-09T16:00:00.000Z", next_expected_at: "2026-04-10T16:00:00.000Z" },
    ],
  });
  renderIt();
  const el = await screen.findByTestId("bank-refresh-status");
  expect(el.querySelector("summary")!.textContent).toBe("bank data: next in ~4h");
  expect(el.textContent).toContain("Northwind Bank");
  expect(el.textContent).toContain("10h ago");
  expect(el.textContent).toContain("next in ~14h");
});

test("an overdue refresh reads as due any time", async () => {
  const { api } = await import("../../lib/api");
  (api.feedHealth as ReturnType<typeof vi.fn>).mockResolvedValue({
    stale: [],
    institutions: [
      { institution: "Northwind Bank", refreshed_at: "2026-04-09T02:00:00.000Z", next_expected_at: "2026-04-10T02:00:00.000Z" },
    ],
  });
  renderIt();
  const el = await screen.findByTestId("bank-refresh-status");
  expect(el.querySelector("summary")!.textContent).toBe("bank data: due any time");
});
