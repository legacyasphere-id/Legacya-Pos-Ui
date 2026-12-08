import type { CheckoutItem, CheckoutTotals } from './transactionService';

export type LedgerEventType = 'pos.sale.completed' | 'pos.shift_closed';

export interface LedgerStreamLine {
  sku: string;
  name: string;
  qty: number;
  unit_price: number;
  cogs_amount: number;
}

export interface LedgerStreamPayload {
  external_ref: string;
  currency: 'IDR';
  subtotal: number;
  tax_ppn: number;
  total: number;
  cogs_total?: number;
  transaction_count?: number;
  payment_method: string;
  lines: LedgerStreamLine[];
}

export interface LedgerStreamEnvelope {
  event_id: string;
  event_type: LedgerEventType;
  schema_version: '1.0';
  tenant_id: string;
  source_app: 'legacya-pos';
  occurred_at: string;
  idempotency_key: string;
  payload: LedgerStreamPayload;
}

export interface LedgerStreamConfig {
  enabled: boolean;
  ledgerUrl: string;
  tenantId: string;
  signingSecret: string;
}

export type StreamDeliveryStatus =
  | 'queued'
  | 'sending'
  | 'processed'
  | 'needs_review'
  | 'duplicate_ignored'
  | 'failed';

export interface StreamDeliveryOutcome {
  ok: boolean;
  status: StreamDeliveryStatus;
  httpStatus: number | null;
  inboxId: string | null;
  journalEntryId: string | null;
  errorMessage: string | null;
}

export interface ShiftSaleSummaryInput {
  txnNo: string;
  netSubtotal: number;
  taxAmount: number;
  grandTotal: number;
  cogsTotal: number;
  paymentMethod: string;
}

function utf8ToBytes(input: string): Uint8Array {
  const encoded = encodeURIComponent(input);
  const bytes: number[] = [];
  for (let i = 0; i < encoded.length; i += 1) {
    if (encoded[i] === '%') {
      bytes.push(parseInt(encoded.slice(i + 1, i + 3), 16));
      i += 2;
    } else {
      bytes.push(encoded.charCodeAt(i));
    }
  }
  return new Uint8Array(bytes);
}

function bytesToHex(buffer: ArrayBuffer): string {
  const view = new Uint8Array(buffer);
  let hex = '';
  for (let i = 0; i < view.length; i += 1) {
    hex += view[i].toString(16).padStart(2, '0');
  }
  return hex;
}

export function generateStreamEventId(nowMs = Date.now()): string {
  const alphabet = '0123456789ABCDEFGHJKMNPQRSTVWXYZ';
  let time = Math.floor(nowMs);
  let timePart = '';
  for (let i = 0; i < 10; i += 1) {
    timePart = alphabet[time % 32] + timePart;
    time = Math.floor(time / 32);
  }

  const randBytes = new Uint8Array(16);
  if (typeof crypto !== 'undefined' && typeof crypto.getRandomValues === 'function') {
    crypto.getRandomValues(randBytes);
  } else {
    for (let i = 0; i < 16; i += 1) {
      randBytes[i] = Math.floor(Math.random() * 256);
    }
  }

  let randPart = '';
  for (let i = 0; i < 16; i += 1) {
    randPart += alphabet[randBytes[i] % 32];
  }

  return `${timePart}${randPart}`;
}

export async function signLedgerPayload(
  timestamp: string,
  rawBody: string,
  signingSecret: string,
): Promise<string> {
  const secretTrimmed = signingSecret.trim();
  if (!secretTrimmed) {
    throw new Error('Ledger stream signing secret is empty');
  }

  const keyBytes = utf8ToBytes(secretTrimmed);
  const messageBytes = utf8ToBytes(`${timestamp}.${rawBody}`);

  const cryptoKey = await crypto.subtle.importKey(
    'raw',
    keyBytes.buffer as ArrayBuffer,
    { name: 'HMAC', hash: 'SHA-256' },
    false,
    ['sign'],
  );

  const signatureBuffer = await crypto.subtle.sign(
    'HMAC',
    cryptoKey,
    messageBytes.buffer as ArrayBuffer,
  );

  return bytesToHex(signatureBuffer);
}

export function normalizeLedgerBaseUrl(rawUrl: string): string {
  return rawUrl.trim().replace(/\/+$/, '');
}

export function buildSaleCompletedEnvelope(params: {
  tenantId: string;
  txnNo: string;
  items: CheckoutItem[];
  totals: CheckoutTotals;
  paymentMethod: string;
  occurredAt?: string;
  eventId?: string;
}): LedgerStreamEnvelope {
  const netSubtotal = Math.round(params.totals.subtotal - params.totals.discount_amount);
  const taxPpn = Math.round(params.totals.tax_amount);
  const grandTotal = Math.round(params.totals.grand_total);

  if (netSubtotal < 0 || taxPpn < 0 || grandTotal <= 0 || netSubtotal + taxPpn !== grandTotal) {
    throw new Error(
      `Invalid integer IDR totals for ${params.txnNo}: subtotal (${netSubtotal}) + tax (${taxPpn}) must equal total (${grandTotal})`,
    );
  }

  const lines: LedgerStreamLine[] = params.items.map((item, idx) => ({
    sku:
      item.sku_snapshot && item.sku_snapshot.trim() !== ''
        ? item.sku_snapshot.trim()
        : `SKU-${idx + 1}`,
    name: item.name_snapshot,
    qty: Math.max(1, Math.round(item.qty)),
    unit_price: Math.max(0, Math.round(item.price_snapshot)),
    cogs_amount: Math.max(0, Math.round(item.cost_snapshot * item.qty)),
  }));

  const cogsTotal = lines.reduce((sum, line) => sum + line.cogs_amount, 0);

  return {
    event_id: params.eventId ?? generateStreamEventId(),
    event_type: 'pos.sale.completed',
    schema_version: '1.0',
    tenant_id: params.tenantId.trim(),
    source_app: 'legacya-pos',
    occurred_at: params.occurredAt ?? new Date().toISOString(),
    idempotency_key: `pos:order:${params.txnNo.trim()}`,
    payload: {
      external_ref: params.txnNo.trim(),
      currency: 'IDR',
      subtotal: netSubtotal,
      tax_ppn: taxPpn,
      total: grandTotal,
      cogs_total: cogsTotal,
      payment_method: params.paymentMethod.trim() || 'cash',
      lines,
    },
  };
}

export function buildShiftClosedEnvelope(params: {
  tenantId: string;
  shiftRef: string;
  sales: ShiftSaleSummaryInput[];
  occurredAt?: string;
  eventId?: string;
}): LedgerStreamEnvelope {
  if (params.sales.length === 0) {
    throw new Error('Cannot build shift close stream event without completed sales');
  }

  let subtotal = 0;
  let taxPpn = 0;
  let total = 0;
  let cogsTotal = 0;
  const methods = new Set<string>();

  for (const sale of params.sales) {
    subtotal += Math.round(sale.netSubtotal);
    taxPpn += Math.round(sale.taxAmount);
    total += Math.round(sale.grandTotal);
    cogsTotal += Math.max(0, Math.round(sale.cogsTotal));
    if (sale.paymentMethod) {
      methods.add(sale.paymentMethod);
    }
  }

  if (subtotal < 0 || taxPpn < 0 || total <= 0 || subtotal + taxPpn !== total) {
    throw new Error('Aggregated shift totals failed deterministic balance check');
  }

  const paymentMethod = methods.size === 1 ? Array.from(methods)[0] : 'mixed';

  return {
    event_id: params.eventId ?? generateStreamEventId(),
    event_type: 'pos.shift_closed',
    schema_version: '1.0',
    tenant_id: params.tenantId.trim(),
    source_app: 'legacya-pos',
    occurred_at: params.occurredAt ?? new Date().toISOString(),
    idempotency_key: `pos:shift:${params.shiftRef.trim()}`,
    payload: {
      external_ref: params.shiftRef.trim(),
      currency: 'IDR',
      subtotal,
      tax_ppn: taxPpn,
      total,
      cogs_total: cogsTotal,
      transaction_count: params.sales.length,
      payment_method: paymentMethod,
      lines: [
        {
          sku: 'POS-SHIFT-SUMMARY',
          name: `Shift Summary (${params.sales.length} orders)`,
          qty: params.sales.length,
          unit_price: Math.round(subtotal / params.sales.length),
          cogs_amount: cogsTotal,
        },
      ],
    },
  };
}

export async function sendSignedStreamEnvelope(
  config: Pick<LedgerStreamConfig, 'ledgerUrl' | 'signingSecret'>,
  envelope: LedgerStreamEnvelope,
  nowUnixSeconds?: number,
): Promise<StreamDeliveryOutcome> {
  const baseUrl = normalizeLedgerBaseUrl(config.ledgerUrl);
  if (!baseUrl) {
    return {
      ok: false,
      status: 'failed',
      httpStatus: null,
      inboxId: null,
      journalEntryId: null,
      errorMessage: 'Ledger base URL is not configured',
    };
  }

  const secret = config.signingSecret.trim();
  if (!secret) {
    return {
      ok: false,
      status: 'failed',
      httpStatus: null,
      inboxId: null,
      journalEntryId: null,
      errorMessage: 'HMAC signing secret is missing (enter it in Settings > Integrations)',
    };
  }

  if (!envelope.tenant_id.trim()) {
    return {
      ok: false,
      status: 'failed',
      httpStatus: null,
      inboxId: null,
      journalEntryId: null,
      errorMessage: 'Workspace Tenant ID is not configured',
    };
  }

  try {
    const rawBody = JSON.stringify(envelope);
    const timestamp = String(nowUnixSeconds ?? Math.floor(Date.now() / 1000));
    const signature = await signLedgerPayload(timestamp, rawBody, secret);

    const response = await fetch(`${baseUrl}/api/v1/streams/events`, {
      method: 'POST',
      headers: {
        Accept: 'application/json',
        'Content-Type': 'application/json',
        'X-Legacya-Source': 'legacya-pos',
        'X-Legacya-Timestamp': timestamp,
        'X-Legacya-Signature': signature,
      },
      body: rawBody,
    });

    const body = (await response.json().catch(() => ({}))) as Record<string, unknown>;
    const rawStatus = typeof body.status === 'string' ? body.status : '';
    const inboxId = typeof body.inbox_id === 'string' ? body.inbox_id : null;
    const journalEntryId = typeof body.journal_entry_id === 'string' ? body.journal_entry_id : null;

    if (response.ok) {
      const normalizedStatus: StreamDeliveryStatus =
        rawStatus === 'duplicate_ignored'
          ? 'duplicate_ignored'
          : rawStatus === 'needs_review'
            ? 'needs_review'
            : 'processed';

      return {
        ok: true,
        status: normalizedStatus,
        httpStatus: response.status,
        inboxId,
        journalEntryId,
        errorMessage: null,
      };
    }

    const message =
      typeof body.message === 'string' && body.message.trim() !== ''
        ? body.message
        : `Ledger stream rejected event (HTTP ${response.status})`;

    return {
      ok: false,
      status: 'failed',
      httpStatus: response.status,
      inboxId,
      journalEntryId,
      errorMessage: message,
    };
  } catch (err: unknown) {
    return {
      ok: false,
      status: 'failed',
      httpStatus: null,
      inboxId: null,
      journalEntryId: null,
      errorMessage: err instanceof Error ? err.message : 'Network error reaching Legacya Ledger',
    };
  }
}

export async function pingLedgerHealth(
  ledgerUrl: string,
): Promise<{ ok: boolean; service: string; message: string }> {
  const baseUrl = normalizeLedgerBaseUrl(ledgerUrl);
  if (!baseUrl) {
    return { ok: false, service: '', message: 'Enter a valid Ledger Base URL first' };
  }

  try {
    const response = await fetch(`${baseUrl}/api/v1/health`, {
      method: 'GET',
      headers: { Accept: 'application/json' },
    });
    const body = (await response.json().catch(() => ({}))) as Record<string, unknown>;

    if (response.ok && body.status === 'ok') {
      const serviceName = typeof body.service === 'string' ? body.service : 'legacya-ledger';
      return {
        ok: true,
        service: serviceName,
        message: `Connected to ${serviceName} (${baseUrl})`,
      };
    }

    return {
      ok: false,
      service: '',
      message: `Unexpected health response (HTTP ${response.status})`,
    };
  } catch (err: unknown) {
    return {
      ok: false,
      service: '',
      message:
        err instanceof Error ? err.message : 'Unable to reach Legacya Ledger health endpoint',
    };
  }
}
