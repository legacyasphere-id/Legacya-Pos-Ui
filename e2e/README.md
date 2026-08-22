# E2E tests (Playwright)

Browser end-to-end tests, kept separate from the Vitest unit/service suite.
Specs are named `*.e2e.ts` so `vitest run` never collects them; Playwright
picks them up via `playwright.config.ts` (`testMatch: **/*.e2e.ts`).

> **Runner not committed.** `@playwright/test` is intentionally **not** a
> committed devDependency (keeps `package-lock.json` in sync for CI's
> `npm ci`). Install it before running:
>
> ```bash
> npm i -D @playwright/test
> npx playwright install chromium   # browser binaries (one-time)
> ```

## Run

```bash
npm run test:e2e
```

## Required environment

| Var | Purpose |
|---|---|
| `E2E_BASE_URL` | App URL under test (default `http://localhost:5173`; use the Vercel preview/prod URL in CI) |
| `E2E_EMAIL` / `E2E_PASSWORD` | A cashier or owner login |
| `E2E_SUPABASE_URL` | Supabase project URL |
| `E2E_SUPABASE_ANON_KEY` | Anon key (the test signs in, so RLS lets it read `inventory`) |
| `E2E_PRODUCT_NAME` | Exact name of a **seeded, available, in-stock** product |

If any are unset, the spec `test.skip`s itself (so it won't fail CI when the
environment isn't provisioned).

## Status

`cashier.e2e.ts` (login → search → add → checkout → inventory decrements) was
**authored but not yet executed** — the authoring sandbox had no browser network
egress to Supabase/Vercel, an empty catalog, and no credentials. First run
against a reachable, seeded project may need minor selector tuning; the
inventory-decrement assertion queries the DB directly (the Inventory page is
still mock).
