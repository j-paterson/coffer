-- When the provider last refreshed this account from the institution
-- (SimpleFIN `balance-date`), as opposed to when we last synced. An account
-- the provider keeps returning but stopped refreshing is a dead feed —
-- typically a replaced card — and the next expected refresh is roughly a
-- day after the institution's latest one.
ALTER TABLE accounts ADD COLUMN provider_refreshed_at TEXT;
