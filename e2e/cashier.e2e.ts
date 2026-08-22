import { test, expect } from '@playwright/test';
import { createClient } from '@supabase/supabase-js';

/**
 * E2E: cashier checkout flow
 *   login → search product → add to cart → checkout → inventory decrements
 *
 * Mirrors the Sprint 1D acceptance scenario (mvp.acceptance.test.ts) at the UI
 * layer. The inventory-decrement check queries the DB directly because the
 * Inventory *page* is still mock and does not reflect live stock.
 *
 * ⚠️ AUTHORED BUT NOT EXECUTED in the authoring sandbox (no browser network
 * egress to Supabase/Vercel, empty catalog, no credentials). Run it in CI or
 * locally against a reachable, SEEDED project. Selectors follow the current
 * Login.jsx / Cashier.tsx DOM — adjust if the UI changes.
 *
 * Required env:
 *   E2E_BASE_URL           app URL (default http://localhost:5173)
 *   E2E_EMAIL / E2E_PASSWORD   a cashier or owner login
 *   E2E_SUPABASE_URL       Supabase project URL
 *   E2E_SUPABASE_ANON_KEY  anon key (the test signs in, so RLS read on inventory works)
 *   E2E_PRODUCT_NAME       exact name of a seeded, available, in-stock product
 */

const {
  E2E_EMAIL,
  E2E_PASSWORD,
  E2E_SUPABASE_URL,
  E2E_SUPABASE_ANON_KEY,
  E2E_PRODUCT_NAME,
} = process.env;

test.describe('cashier checkout', () => {
  test.skip(
    !E2E_EMAIL ||
      !E2E_PASSWORD ||
      !E2E_SUPABASE_URL ||
      !E2E_SUPABASE_ANON_KEY ||
      !E2E_PRODUCT_NAME,
    'Set E2E_EMAIL, E2E_PASSWORD, E2E_SUPABASE_URL, E2E_SUPABASE_ANON_KEY and E2E_PRODUCT_NAME to run',
  );

  test('checkout decrements inventory by the quantity sold', async ({ page }) => {
    // DB client, signed in so RLS permits reading inventory.
    const db = createClient(E2E_SUPABASE_URL!, E2E_SUPABASE_ANON_KEY!);
    const { error: authErr } = await db.auth.signInWithPassword({
      email: E2E_EMAIL!,
      password: E2E_PASSWORD!,
    });
    expect(authErr, 'Supabase sign-in failed').toBeNull();

    // Resolve the product and its starting stock.
    const { data: product, error: pErr } = await db
      .from('product')
      .select('id, name')
      .eq('name', E2E_PRODUCT_NAME!)
      .single();
    expect(pErr, `product "${E2E_PRODUCT_NAME}" not found`).toBeNull();

    const { data: invBefore, error: iErr } = await db
      .from('inventory')
      .select('qty_on_hand')
      .eq('product_id', product!.id)
      .single();
    expect(iErr, 'inventory row not found').toBeNull();
    const before = invBefore!.qty_on_hand as number;
    expect(before, 'product must be in stock to test a sale').toBeGreaterThan(0);

    // UI: log in.
    await page.goto('/login');
    await page.getByPlaceholder('you@example.com').fill(E2E_EMAIL!);
    await page.getByPlaceholder('••••••••').fill(E2E_PASSWORD!);
    await page.getByRole('button', { name: 'Sign in' }).click();
    await expect(page).toHaveURL(/\/dashboard/);

    // UI: cashier → search → add to cart.
    await page.goto('/cashier');
    await page.getByPlaceholder('Search products…').fill(E2E_PRODUCT_NAME!);
    // Product tile (add a data-testid to Cashier.tsx if this proves flaky).
    await page.getByText(E2E_PRODUCT_NAME!, { exact: false }).first().click();

    // UI: checkout.
    const charge = page.getByRole('button', { name: /^Charge/ });
    await expect(charge).toBeEnabled();
    await charge.click();
    // Success proxy: the button leaves the "Processing…" state without erroring.
    await expect(charge).toBeEnabled({ timeout: 15_000 });

    // Authoritative check: inventory decremented by 1 in the DB.
    await expect
      .poll(
        async () => {
          const { data } = await db
            .from('inventory')
            .select('qty_on_hand')
            .eq('product_id', product!.id)
            .single();
          return (data?.qty_on_hand ?? null) as number | null;
        },
        { timeout: 15_000, message: 'inventory did not decrement' },
      )
      .toBe(before - 1);
  });
});
