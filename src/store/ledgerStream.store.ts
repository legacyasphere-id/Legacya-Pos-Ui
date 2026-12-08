import { create } from 'zustand';
import type { CheckoutItem, CheckoutTotals } from '../services/transactionService';
import {
  buildSaleCompletedEnvelope,
  buildShiftClosedEnvelope,
  pingLedgerHealth,
  sendSignedStreamEnvelope,
  type LedgerStreamConfig,
  type LedgerStreamEnvelope,
  type ShiftSaleSummaryInput,
  type StreamDeliveryStatus,
} from '../services/ledgerStreamService';

const CONFIG_STORAGE_KEY = 'legacya_pos_ledger_config_v1';
const SECRET_SESSION_KEY = 'legacya_pos_ledger_secret_v1';
const OUTBOX_STORAGE_KEY = 'legacya_pos_ledger_outbox_v1';
const SHIFT_STORAGE_KEY = 'legacya_pos_shift_sales_v1';
const MAX_OUTBOX_ITEMS = 50;

export interface LedgerOutboxRecord {
  id: string;
  envelope: LedgerStreamEnvelope;
  status: StreamDeliveryStatus;
  attempts: number;
  httpStatus: number | null;
  inboxId: string | null;
  journalEntryId: string | null;
  errorMessage: string | null;
  createdAt: string;
  updatedAt: string;
}

export interface LedgerHealthState {
  checking: boolean;
  ok: boolean | null;
  message: string;
}

interface PersistedNonSecretConfig {
  enabled: boolean;
  ledgerUrl: string;
  tenantId: string;
}

function getDefaultBaseUrl(): string {
  const envUrl = import.meta.env?.VITE_LEDGER_API_URL as string | undefined;
  return envUrl && envUrl.trim() !== '' ? envUrl.trim() : 'http://127.0.0.1:8000';
}

function getDefaultTenantId(): string {
  const envTenant = import.meta.env?.VITE_LEDGER_TENANT_ID as string | undefined;
  return envTenant && envTenant.trim() !== '' ? envTenant.trim() : '';
}

function loadInitialConfig(): LedgerStreamConfig {
  let nonSecret: PersistedNonSecretConfig = {
    enabled: false,
    ledgerUrl: getDefaultBaseUrl(),
    tenantId: getDefaultTenantId(),
  };

  try {
    const raw = localStorage.getItem(CONFIG_STORAGE_KEY);
    if (raw) {
      const parsed = JSON.parse(raw) as Partial<PersistedNonSecretConfig>;
      nonSecret = {
        enabled: Boolean(parsed.enabled),
        ledgerUrl:
          typeof parsed.ledgerUrl === 'string' && parsed.ledgerUrl.trim() !== ''
            ? parsed.ledgerUrl.trim()
            : getDefaultBaseUrl(),
        tenantId:
          typeof parsed.tenantId === 'string' ? parsed.tenantId.trim() : getDefaultTenantId(),
      };
    }
  } catch {
    /* ignore storage errors */
  }

  let signingSecret = '';
  try {
    signingSecret = sessionStorage.getItem(SECRET_SESSION_KEY) ?? '';
  } catch {
    /* ignore storage errors */
  }

  return {
    ...nonSecret,
    signingSecret,
  };
}

function loadInitialOutbox(): LedgerOutboxRecord[] {
  try {
    const raw = localStorage.getItem(OUTBOX_STORAGE_KEY);
    if (!raw) return [];
    const parsed = JSON.parse(raw);
    return Array.isArray(parsed) ? (parsed as LedgerOutboxRecord[]).slice(0, MAX_OUTBOX_ITEMS) : [];
  } catch {
    return [];
  }
}

function loadInitialShiftSales(): ShiftSaleSummaryInput[] {
  try {
    const raw = localStorage.getItem(SHIFT_STORAGE_KEY);
    if (!raw) return [];
    const parsed = JSON.parse(raw);
    return Array.isArray(parsed) ? (parsed as ShiftSaleSummaryInput[]) : [];
  } catch {
    return [];
  }
}

function persistConfig(config: LedgerStreamConfig): void {
  try {
    const nonSecret: PersistedNonSecretConfig = {
      enabled: config.enabled,
      ledgerUrl: config.ledgerUrl,
      tenantId: config.tenantId,
    };
    localStorage.setItem(CONFIG_STORAGE_KEY, JSON.stringify(nonSecret));
    if (config.signingSecret) {
      sessionStorage.setItem(SECRET_SESSION_KEY, config.signingSecret);
    } else {
      sessionStorage.removeItem(SECRET_SESSION_KEY);
    }
  } catch {
    /* ignore storage errors */
  }
}

function persistOutbox(records: LedgerOutboxRecord[]): void {
  try {
    localStorage.setItem(OUTBOX_STORAGE_KEY, JSON.stringify(records.slice(0, MAX_OUTBOX_ITEMS)));
  } catch {
    /* ignore storage errors */
  }
}

function persistShiftSales(sales: ShiftSaleSummaryInput[]): void {
  try {
    localStorage.setItem(SHIFT_STORAGE_KEY, JSON.stringify(sales));
  } catch {
    /* ignore storage errors */
  }
}

export interface LedgerStreamStoreState {
  config: LedgerStreamConfig;
  outbox: LedgerOutboxRecord[];
  shiftSales: ShiftSaleSummaryInput[];
  syncing: boolean;
  lastError: string | null;
  health: LedgerHealthState;
  updateConfig: (patch: Partial<LedgerStreamConfig>) => void;
  checkHealth: () => Promise<boolean>;
  enqueueAndDispatch: (envelope: LedgerStreamEnvelope) => Promise<LedgerOutboxRecord>;
  recordAndStreamSale: (params: {
    txnNo: string;
    items: CheckoutItem[];
    totals: CheckoutTotals;
    paymentMethod: string;
  }) => Promise<LedgerOutboxRecord | null>;
  closeShiftAndStream: (customShiftRef?: string) => Promise<LedgerOutboxRecord | null>;
  retryRecord: (recordId: string) => Promise<LedgerOutboxRecord | null>;
  retryAllPending: () => Promise<void>;
  clearDeliveredOutbox: () => void;
  resetStoreForTests: () => void;
}

export const useLedgerStreamStore = create<LedgerStreamStoreState>((set, get) => ({
  config: loadInitialConfig(),
  outbox: loadInitialOutbox(),
  shiftSales: loadInitialShiftSales(),
  syncing: false,
  lastError: null,
  health: {
    checking: false,
    ok: null,
    message: '',
  },

  updateConfig: (patch) => {
    const nextConfig: LedgerStreamConfig = {
      ...get().config,
      ...patch,
    };
    persistConfig(nextConfig);
    set({ config: nextConfig, lastError: null });
  },

  checkHealth: async () => {
    set({ health: { checking: true, ok: null, message: 'Checking Legacya Ledger...' } });
    const result = await pingLedgerHealth(get().config.ledgerUrl);
    set({
      health: {
        checking: false,
        ok: result.ok,
        message: result.message,
      },
    });
    return result.ok;
  },

  enqueueAndDispatch: async (envelope) => {
    const nowIso = new Date().toISOString();
    const initialRecord: LedgerOutboxRecord = {
      id: envelope.event_id,
      envelope,
      status: 'queued',
      attempts: 0,
      httpStatus: null,
      inboxId: null,
      journalEntryId: null,
      errorMessage: null,
      createdAt: nowIso,
      updatedAt: nowIso,
    };

    const prepended = [initialRecord, ...get().outbox].slice(0, MAX_OUTBOX_ITEMS);
    persistOutbox(prepended);
    set({ outbox: prepended });

    const { config } = get();
    if (!config.enabled || !config.tenantId.trim() || !config.signingSecret.trim()) {
      const queuedReason = !config.enabled
        ? 'Stream disabled; event saved in local POS outbox'
        : 'Missing Tenant ID or HMAC secret; event queued locally';
      const updatedQueued: LedgerOutboxRecord = {
        ...initialRecord,
        status: 'queued',
        errorMessage: queuedReason,
        updatedAt: new Date().toISOString(),
      };
      const nextList = get().outbox.map((r) => (r.id === initialRecord.id ? updatedQueued : r));
      persistOutbox(nextList);
      set({ outbox: nextList });
      return updatedQueued;
    }

    set({ syncing: true, lastError: null });
    const sendingList = get().outbox.map((r) =>
      r.id === initialRecord.id
        ? { ...r, status: 'sending' as const, attempts: r.attempts + 1 }
        : r,
    );
    set({ outbox: sendingList });

    const outcome = await sendSignedStreamEnvelope(config, envelope);
    const finalized: LedgerOutboxRecord = {
      ...initialRecord,
      status: outcome.status,
      attempts: 1,
      httpStatus: outcome.httpStatus,
      inboxId: outcome.inboxId,
      journalEntryId: outcome.journalEntryId,
      errorMessage: outcome.errorMessage,
      updatedAt: new Date().toISOString(),
    };

    const nextOutbox = get().outbox.map((r) => (r.id === initialRecord.id ? finalized : r));
    persistOutbox(nextOutbox);
    set({
      outbox: nextOutbox,
      syncing: false,
      lastError: outcome.ok ? null : outcome.errorMessage,
    });

    return finalized;
  },

  recordAndStreamSale: async ({ txnNo, items, totals, paymentMethod }) => {
    const netSubtotal = Math.round(totals.subtotal - totals.discount_amount);
    const cogsTotal = items.reduce(
      (sum, item) => sum + Math.max(0, Math.round(item.cost_snapshot * item.qty)),
      0,
    );

    const nextShiftSales: ShiftSaleSummaryInput[] = [
      ...get().shiftSales,
      {
        txnNo,
        netSubtotal,
        taxAmount: Math.round(totals.tax_amount),
        grandTotal: Math.round(totals.grand_total),
        cogsTotal,
        paymentMethod,
      },
    ];
    persistShiftSales(nextShiftSales);
    set({ shiftSales: nextShiftSales });

    const { config } = get();
    if (!config.enabled && !config.tenantId.trim()) {
      return null;
    }

    const envelope = buildSaleCompletedEnvelope({
      tenantId: config.tenantId || 'unconfigured-tenant',
      txnNo,
      items,
      totals,
      paymentMethod,
    });

    return get().enqueueAndDispatch(envelope);
  },

  closeShiftAndStream: async (customShiftRef) => {
    const { shiftSales, config } = get();
    if (shiftSales.length === 0) {
      set({ lastError: 'No completed sales in the current shift to close' });
      return null;
    }

    const now = new Date();
    const stamp = `${now.getFullYear()}${String(now.getMonth() + 1).padStart(2, '0')}${String(
      now.getDate(),
    ).padStart(2, '0')}-${String(now.getHours()).padStart(2, '0')}${String(
      now.getMinutes(),
    ).padStart(2, '0')}`;
    const shiftRef = customShiftRef ?? `SHIFT-${stamp}`;

    const envelope = buildShiftClosedEnvelope({
      tenantId: config.tenantId || 'unconfigured-tenant',
      shiftRef,
      sales: shiftSales,
    });

    persistShiftSales([]);
    set({ shiftSales: [] });

    return get().enqueueAndDispatch(envelope);
  },

  retryRecord: async (recordId) => {
    const target = get().outbox.find((r) => r.id === recordId);
    if (!target) return null;

    const { config } = get();
    const patchedEnvelope: LedgerStreamEnvelope = {
      ...target.envelope,
      tenant_id:
        target.envelope.tenant_id === 'unconfigured-tenant' && config.tenantId.trim() !== ''
          ? config.tenantId.trim()
          : target.envelope.tenant_id,
    };

    set({ syncing: true, lastError: null });
    const nextAttempts = target.attempts + 1;
    set({
      outbox: get().outbox.map((r) =>
        r.id === recordId
          ? { ...r, envelope: patchedEnvelope, status: 'sending', attempts: nextAttempts }
          : r,
      ),
    });

    const outcome = await sendSignedStreamEnvelope(config, patchedEnvelope);
    const updated: LedgerOutboxRecord = {
      ...target,
      envelope: patchedEnvelope,
      status: outcome.status,
      attempts: nextAttempts,
      httpStatus: outcome.httpStatus,
      inboxId: outcome.inboxId,
      journalEntryId: outcome.journalEntryId,
      errorMessage: outcome.errorMessage,
      updatedAt: new Date().toISOString(),
    };

    const nextOutbox = get().outbox.map((r) => (r.id === recordId ? updated : r));
    persistOutbox(nextOutbox);
    set({
      outbox: nextOutbox,
      syncing: false,
      lastError: outcome.ok ? null : outcome.errorMessage,
    });

    return updated;
  },

  retryAllPending: async () => {
    const pending = get().outbox.filter((r) => r.status === 'queued' || r.status === 'failed');
    for (const item of pending) {
      await get().retryRecord(item.id);
    }
  },

  clearDeliveredOutbox: () => {
    const remaining = get().outbox.filter((r) => r.status === 'queued' || r.status === 'failed');
    persistOutbox(remaining);
    set({ outbox: remaining });
  },

  resetStoreForTests: () => {
    localStorage.removeItem(CONFIG_STORAGE_KEY);
    localStorage.removeItem(OUTBOX_STORAGE_KEY);
    localStorage.removeItem(SHIFT_STORAGE_KEY);
    sessionStorage.removeItem(SECRET_SESSION_KEY);
    set({
      config: loadInitialConfig(),
      outbox: [],
      shiftSales: [],
      syncing: false,
      lastError: null,
      health: { checking: false, ok: null, message: '' },
    });
  },
}));
