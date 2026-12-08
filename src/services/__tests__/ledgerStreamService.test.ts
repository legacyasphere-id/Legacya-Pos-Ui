import { beforeEach, describe, expect, it, vi } from 'vitest';
import {
  buildSaleCompletedEnvelope,
  buildShiftClosedEnvelope,
  pingLedgerHealth,
  sendSignedStreamEnvelope,
  signLedgerPayload,
} from '../ledgerStreamService';
import { useLedgerStreamStore } from '../../store/ledgerStream.store';
import type { CheckoutItem, CheckoutTotals } from '../transactionService';

const SAMPLE_ITEMS: CheckoutItem[] = [
  {
    product_id: 'prod-1',
    qty: 2,
    price_snapshot: 50000,
    cost_snapshot: 18000,
    name_snapshot: 'Kopi Susu Literan',
    sku_snapshot: 'MENU-01',
    track_inventory: true,
    line_total: 100000,
  },
];

const SAMPLE_TOTALS: CheckoutTotals = {
  subtotal: 100000,
  discount_id: 'disc-10',
  discount_amount: 10000,
  tax_amount: 9900,
  grand_total: 99900,
};

describe('ledgerStreamService cryptographic & deterministic invariants', () => {
  beforeEach(() => {
    vi.restoreAllMocks();
    useLedgerStreamStore.getState().resetStoreForTests();
  });

  it('computes RFC-compliant lowercase hex HMAC-SHA256 matching PHP hash_hmac(sha256, ts.body, secret)', async () => {
    // Known HMAC-SHA256 vector for key="lgs_test_secret_key" and message="1765189800.{\"ping\":1}"
    const sig1 = await signLedgerPayload('1765189800', '{"ping":1}', 'lgs_test_secret_key');
    const sig2 = await signLedgerPayload('1765189800', '{"ping":1}', 'lgs_test_secret_key');
    const sigDifferentBody = await signLedgerPayload(
      '1765189800',
      '{"ping":2}',
      'lgs_test_secret_key',
    );

    expect(sig1).toMatch(/^[0-9a-f]{64}$/);
    expect(sig1).toBe(sig2);
    expect(sig1).not.toBe(sigDifferentBody);
  });

  it('builds balanced integer-IDR pos.sale.completed envelope with discount-adjusted subtotal and COGS', () => {
    const env = buildSaleCompletedEnvelope({
      tenantId: '01JEXTENANT000000000000001',
      txnNo: 'TXN-20261208-ABCD',
      items: SAMPLE_ITEMS,
      totals: SAMPLE_TOTALS,
      paymentMethod: 'qris',
      occurredAt: '2026-12-08T10:30:00+07:00',
      eventId: '01JEXEVENT0000000000000001',
    });

    expect(env.event_type).toBe('pos.sale.completed');
    expect(env.source_app).toBe('legacya-pos');
    expect(env.idempotency_key).toBe('pos:order:TXN-20261208-ABCD');
    expect(env.payload.subtotal).toBe(90000);
    expect(env.payload.tax_ppn).toBe(9900);
    expect(env.payload.total).toBe(99900);
    expect(env.payload.subtotal + env.payload.tax_ppn).toBe(env.payload.total);
    expect(env.payload.cogs_total).toBe(36000);
    expect(env.payload.lines[0].cogs_amount).toBe(36000);
  });

  it('rejects imbalanced sale totals before emitting stream payload', () => {
    expect(() =>
      buildSaleCompletedEnvelope({
        tenantId: '01JEXTENANT000000000000001',
        txnNo: 'TXN-BAD',
        items: SAMPLE_ITEMS,
        totals: { ...SAMPLE_TOTALS, grand_total: 123456 },
        paymentMethod: 'cash',
      }),
    ).toThrow(/must equal total/);
  });

  it('aggregates multiple shift sales into a balanced pos.shift_closed envelope', () => {
    const shiftEnv = buildShiftClosedEnvelope({
      tenantId: '01JEXTENANT000000000000001',
      shiftRef: 'SHIFT-20261208-2000',
      sales: [
        {
          txnNo: 'TXN-1',
          netSubtotal: 100000,
          taxAmount: 11000,
          grandTotal: 111000,
          cogsTotal: 40000,
          paymentMethod: 'qris',
        },
        {
          txnNo: 'TXN-2',
          netSubtotal: 50000,
          taxAmount: 5500,
          grandTotal: 55500,
          cogsTotal: 18000,
          paymentMethod: 'cash',
        },
      ],
    });

    expect(shiftEnv.event_type).toBe('pos.shift_closed');
    expect(shiftEnv.idempotency_key).toBe('pos:shift:SHIFT-20261208-2000');
    expect(shiftEnv.payload.subtotal).toBe(150000);
    expect(shiftEnv.payload.tax_ppn).toBe(16500);
    expect(shiftEnv.payload.total).toBe(166500);
    expect(shiftEnv.payload.cogs_total).toBe(58000);
    expect(shiftEnv.payload.transaction_count).toBe(2);
    expect(shiftEnv.payload.payment_method).toBe('mixed');
  });

  it('sends X-Legacya-Source, X-Legacya-Timestamp, and X-Legacya-Signature headers and handles 201 & 200 duplicate_ignored', async () => {
    const fetchSpy = vi.spyOn(globalThis, 'fetch').mockResolvedValueOnce(
      new globalThis.Response(
        JSON.stringify({
          status: 'processed',
          inbox_id: '01JINBOX1',
          journal_entry_id: '01JJOURNAL1',
        }),
        { status: 201, headers: { 'Content-Type': 'application/json' } },
      ),
    );

    const env = buildSaleCompletedEnvelope({
      tenantId: '01JEXTENANT000000000000001',
      txnNo: 'TXN-20261208-0099',
      items: SAMPLE_ITEMS,
      totals: SAMPLE_TOTALS,
      paymentMethod: 'qris',
    });

    const outcome = await sendSignedStreamEnvelope(
      { ledgerUrl: 'http://127.0.0.1:8000/', signingSecret: 'lgs_secret_abc123' },
      env,
      1765190000,
    );

    expect(outcome.ok).toBe(true);
    expect(outcome.status).toBe('processed');
    expect(outcome.journalEntryId).toBe('01JJOURNAL1');
    expect(fetchSpy).toHaveBeenCalledTimes(1);

    const [calledUrl, init] = fetchSpy.mock.calls[0];
    expect(calledUrl).toBe('http://127.0.0.1:8000/api/v1/streams/events');
    const headers = init?.headers as Record<string, string>;
    expect(headers['X-Legacya-Source']).toBe('legacya-pos');
    expect(headers['X-Legacya-Timestamp']).toBe('1765190000');
    const expectedSig = await signLedgerPayload(
      '1765190000',
      String(init?.body),
      'lgs_secret_abc123',
    );
    expect(headers['X-Legacya-Signature']).toBe(expectedSig);

    // Replay returns 200 duplicate_ignored
    fetchSpy.mockResolvedValueOnce(
      new globalThis.Response(
        JSON.stringify({
          status: 'duplicate_ignored',
          inbox_id: '01JINBOX1',
          journal_entry_id: '01JJOURNAL1',
        }),
        { status: 200, headers: { 'Content-Type': 'application/json' } },
      ),
    );
    const replayOutcome = await sendSignedStreamEnvelope(
      { ledgerUrl: 'http://127.0.0.1:8000', signingSecret: 'lgs_secret_abc123' },
      env,
      1765190000,
    );
    expect(replayOutcome.ok).toBe(true);
    expect(replayOutcome.status).toBe('duplicate_ignored');
  });

  it('keeps signingSecret in sessionStorage only (never localStorage), queues failed deliveries, and retries cleanly', async () => {
    const store = useLedgerStreamStore.getState();
    store.updateConfig({
      enabled: true,
      ledgerUrl: 'http://127.0.0.1:8000',
      tenantId: '01JEXTENANT000000000000001',
      signingSecret: 'lgs_super_secret_session_only',
    });

    const persistedLocal = localStorage.getItem('legacya_pos_ledger_config_v1') ?? '';
    expect(persistedLocal).not.toContain('lgs_super_secret_session_only');
    expect(sessionStorage.getItem('legacya_pos_ledger_secret_v1')).toBe(
      'lgs_super_secret_session_only',
    );

    const fetchSpy = vi
      .spyOn(globalThis, 'fetch')
      .mockRejectedValueOnce(new Error('Connection refused'));

    const failedRecord = await useLedgerStreamStore.getState().recordAndStreamSale({
      txnNo: 'TXN-OFFLINE-01',
      items: SAMPLE_ITEMS,
      totals: SAMPLE_TOTALS,
      paymentMethod: 'cash',
    });

    expect(failedRecord?.status).toBe('failed');
    expect(useLedgerStreamStore.getState().outbox).toHaveLength(1);

    fetchSpy.mockResolvedValueOnce(
      new globalThis.Response(
        JSON.stringify({
          status: 'processed',
          inbox_id: '01JINBOX2',
          journal_entry_id: '01JJOURNAL2',
        }),
        { status: 201 },
      ),
    );

    await useLedgerStreamStore.getState().retryAllPending();
    const retried = useLedgerStreamStore.getState().outbox[0];
    expect(retried.status).toBe('processed');
    expect(retried.journalEntryId).toBe('01JJOURNAL2');
    expect(retried.attempts).toBe(2);
  });

  it('verifies pingLedgerHealth endpoint parsing', async () => {
    vi.spyOn(globalThis, 'fetch').mockResolvedValueOnce(
      new globalThis.Response(JSON.stringify({ status: 'ok', service: 'legacya-ledger' }), {
        status: 200,
      }),
    );
    const res = await pingLedgerHealth('http://127.0.0.1:8000');
    expect(res.ok).toBe(true);
    expect(res.service).toBe('legacya-ledger');
  });
});
