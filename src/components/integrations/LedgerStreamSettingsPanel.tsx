import React, { useState } from 'react';
import {
  Activity,
  AlertCircle,
  CheckCircle2,
  KeyRound,
  Plug,
  RefreshCw,
  Send,
  ShieldCheck,
  Trash2,
} from 'lucide-react';
import { Badge, type BadgeProps } from '../ui/Badge';
import { Button } from '../ui/Button';
import { Card } from '../ui/Card';
import { Input } from '../ui/Input';
import { Switch } from '../ui/Switch';
import { fmtIDR } from '../../utils/formatCurrency';
import {
  buildSaleCompletedEnvelope,
  type StreamDeliveryStatus,
} from '../../services/ledgerStreamService';
import { useLedgerStreamStore } from '../../store/ledgerStream.store';

function statusBadgeTone(status: StreamDeliveryStatus): BadgeProps['tone'] {
  switch (status) {
    case 'processed':
      return 'success';
    case 'duplicate_ignored':
      return 'primary';
    case 'needs_review':
    case 'queued':
    case 'sending':
      return 'warning';
    case 'failed':
      return 'danger';
  }
}

export const LedgerStreamSettingsPanel: React.FC = () => {
  const {
    config,
    outbox,
    shiftSales,
    syncing,
    lastError,
    health,
    updateConfig,
    checkHealth,
    enqueueAndDispatch,
    closeShiftAndStream,
    retryRecord,
    retryAllPending,
    clearDeliveredOutbox,
  } = useLedgerStreamStore();

  const [testingSale, setTestingSale] = useState(false);

  const pendingCount = outbox.filter((r) => r.status === 'queued' || r.status === 'failed').length;

  const handleSendTestSale = async () => {
    setTestingSale(true);
    try {
      const ref = `TXN-TEST-${Date.now().toString().slice(-6)}`;
      const envelope = buildSaleCompletedEnvelope({
        tenantId: config.tenantId || 'unconfigured-tenant',
        txnNo: ref,
        items: [
          {
            product_id: 'test-prod-1',
            qty: 2,
            price_snapshot: 35000,
            cost_snapshot: 12000,
            name_snapshot: 'Signature Kopi Susu',
            sku_snapshot: 'POS-TEST-01',
            track_inventory: false,
            line_total: 70000,
          },
        ],
        totals: {
          subtotal: 70000,
          discount_id: null,
          discount_amount: 0,
          tax_amount: 7700,
          grand_total: 77700,
        },
        paymentMethod: 'qris',
      });
      await enqueueAndDispatch(envelope);
    } finally {
      setTestingSale(false);
    }
  };

  return (
    <div className="space-y-4">
      <Card className="p-5">
        <div className="flex items-start justify-between gap-4 flex-wrap mb-5">
          <div className="flex items-center gap-3">
            <div className="w-10 h-10 rounded-xl bg-primary-soft text-primary-text flex items-center justify-center shrink-0">
              <Plug size={18} strokeWidth={2.2} />
            </div>
            <div>
              <div className="flex items-center gap-2">
                <h3
                  className="text-[14px] font-bold text-ink"
                  style={{ fontFamily: 'Plus Jakarta Sans' }}
                >
                  Legacya Ledger Event Stream
                </h3>
                <Badge tone={config.enabled ? 'success' : 'neutral'} dot size="sm">
                  {config.enabled ? 'Enabled' : 'Disabled'}
                </Badge>
              </div>
              <p className="text-[12px] text-ink-muted mt-0.5">
                Streams HMAC-SHA256 signed `pos.sale.completed` and `pos.shift_closed` events to
                Legacya Ledger (`/api/v1/streams/events`).
              </p>
            </div>
          </div>

          <Switch checked={config.enabled} onChange={(val) => updateConfig({ enabled: val })} />
        </div>

        <div className="grid grid-cols-1 md:grid-cols-2 gap-4">
          <Input
            label="Ledger Base URL"
            placeholder="http://127.0.0.1:8000"
            value={config.ledgerUrl}
            onChange={(e) => updateConfig({ ledgerUrl: e.target.value })}
            hint="Base origin of your Legacya Ledger instance"
          />
          <Input
            label="Workspace Tenant ID"
            placeholder="01JEX..."
            value={config.tenantId}
            onChange={(e) => updateConfig({ tenantId: e.target.value })}
            hint="ULID of the target tenant workspace in Legacya Ledger"
          />
        </div>

        <div className="mt-4">
          <Input
            label="Stream HMAC Signing Secret (Session Only)"
            type="password"
            placeholder="lgs_..."
            value={config.signingSecret}
            onChange={(e) => updateConfig({ signingSecret: e.target.value })}
            hint="Generated in Legacya Ledger > Settings > Stream Sources (`legacya-pos`). Kept in browser sessionStorage only."
          />
        </div>

        <div className="mt-4 p-3 rounded-xl bg-app flex items-start gap-2.5 text-[12px] text-ink-soft">
          <ShieldCheck size={15} className="text-primary-text shrink-0 mt-0.5" />
          <span>
            Security boundary: requests sign `timestamp.raw_body` with HMAC-SHA256
            (`X-Legacya-Source: legacya-pos`) and deduplicate on `(tenant_id, idempotency_key)`. The
            secret is never persisted to permanent localStorage.
          </span>
        </div>

        {health.message && (
          <div
            role="status"
            className={`mt-4 flex items-center gap-2 rounded-xl p-3 text-[12.5px] ${
              health.checking
                ? 'bg-surface text-ink-soft'
                : health.ok
                  ? 'bg-success-soft text-success-text'
                  : 'bg-danger-soft text-danger-text'
            }`}
          >
            {health.checking ? (
              <RefreshCw size={14} className="animate-spin shrink-0" />
            ) : health.ok ? (
              <CheckCircle2 size={14} className="shrink-0" />
            ) : (
              <AlertCircle size={14} className="shrink-0" />
            )}
            <span>{health.message}</span>
          </div>
        )}

        <div className="mt-5 flex items-center gap-2.5 flex-wrap">
          <Button
            variant="secondary"
            size="sm"
            icon={Activity}
            disabled={health.checking}
            onClick={() => void checkHealth()}
          >
            {health.checking ? 'Pinging...' : 'Test Health Ping'}
          </Button>
          <Button
            variant="primary"
            size="sm"
            icon={Send}
            disabled={syncing || testingSale}
            onClick={() => void handleSendTestSale()}
          >
            {testingSale ? 'Streaming...' : 'Send Test Sale Event'}
          </Button>
          {shiftSales.length > 0 && (
            <Button
              variant="soft"
              size="sm"
              icon={KeyRound}
              disabled={syncing}
              onClick={() => void closeShiftAndStream()}
            >
              Close Shift ({shiftSales.length} sales)
            </Button>
          )}
        </div>
      </Card>

      <Card className="overflow-hidden">
        <div className="px-5 py-4 border-b border-line-soft flex items-center justify-between flex-wrap gap-2">
          <div>
            <h3
              className="text-[14px] font-bold text-ink"
              style={{ fontFamily: 'Plus Jakarta Sans' }}
            >
              Stream Outbox & Delivery Queue
            </h3>
            <p className="text-[11.5px] text-ink-muted mt-0.5 tabular-nums">
              {outbox.length} recorded events · {pendingCount} pending retry · {shiftSales.length}{' '}
              open shift sales
            </p>
          </div>
          <div className="flex items-center gap-2">
            {pendingCount > 0 && (
              <Button
                variant="secondary"
                size="sm"
                icon={RefreshCw}
                disabled={syncing}
                onClick={() => void retryAllPending()}
              >
                Retry Pending ({pendingCount})
              </Button>
            )}
            {outbox.length > pendingCount && (
              <Button
                variant="ghost"
                size="sm"
                icon={Trash2}
                disabled={syncing}
                onClick={clearDeliveredOutbox}
              >
                Clear Delivered
              </Button>
            )}
          </div>
        </div>

        {syncing && (
          <div className="px-5 py-3 bg-surface-2 border-b border-line-soft flex items-center gap-2 text-[12.5px] text-ink-soft">
            <RefreshCw size={14} className="animate-spin text-primary-text" />
            <span>Dispatching signed stream event to Legacya Ledger...</span>
          </div>
        )}

        {lastError && (
          <div
            role="alert"
            className="px-5 py-3 bg-danger-soft border-b border-line-soft flex items-center justify-between gap-3 text-[12.5px] text-danger-text"
          >
            <div className="flex items-center gap-2">
              <AlertCircle size={15} className="shrink-0" />
              <span>{lastError}</span>
            </div>
            {pendingCount > 0 && (
              <button
                onClick={() => void retryAllPending()}
                className="font-bold underline hover:no-underline shrink-0"
              >
                Retry now
              </button>
            )}
          </div>
        )}

        {outbox.length === 0 ? (
          <div className="p-10 text-center">
            <div className="w-12 h-12 mx-auto rounded-2xl bg-app flex items-center justify-center text-ink-muted mb-3">
              <Plug size={20} />
            </div>
            <p className="text-[14px] font-semibold text-ink">No stream events yet</p>
            <p className="text-[12.5px] text-ink-muted mt-1 max-w-md mx-auto">
              Complete an order in POS Cashier or click Send Test Sale Event above to emit a signed
              accounting event into Legacya Ledger.
            </p>
          </div>
        ) : (
          <div className="overflow-x-auto">
            <table className="w-full">
              <thead>
                <tr className="text-[10.5px] font-semibold text-ink-muted uppercase tracking-wider bg-surface-2">
                  <th className="text-left px-5 py-2.5">Event & Ref</th>
                  <th className="text-left px-3 py-2.5">Idempotency Key</th>
                  <th className="text-right px-3 py-2.5">Total (IDR)</th>
                  <th className="text-left px-3 py-2.5">Status</th>
                  <th className="text-left px-3 py-2.5">Ledger Journal</th>
                  <th className="text-right px-5 py-2.5">Action</th>
                </tr>
              </thead>
              <tbody>
                {outbox.map((record) => (
                  <tr
                    key={record.id}
                    className="text-[12.5px] border-t border-line-soft hover:bg-surface-2 transition-colors"
                  >
                    <td className="px-5 py-3">
                      <p className="font-semibold text-ink">{record.envelope.event_type}</p>
                      <p className="text-[11px] text-ink-muted tabular-nums">
                        {record.envelope.payload.external_ref}
                      </p>
                    </td>
                    <td className="px-3 py-3 font-mono text-[11.5px] text-ink-soft">
                      {record.envelope.idempotency_key}
                    </td>
                    <td className="px-3 py-3 text-right font-bold text-ink tabular-nums">
                      {fmtIDR(record.envelope.payload.total)}
                    </td>
                    <td className="px-3 py-3">
                      <Badge tone={statusBadgeTone(record.status)} size="sm" dot>
                        {record.status}
                      </Badge>
                      {record.errorMessage && (
                        <p className="text-[11px] text-danger-text mt-1 max-w-[220px] truncate">
                          {record.errorMessage}
                        </p>
                      )}
                    </td>
                    <td className="px-3 py-3 font-mono text-[11px] text-ink-muted tabular-nums">
                      {record.journalEntryId ?? '-'}
                    </td>
                    <td className="px-5 py-3 text-right">
                      {(record.status === 'queued' || record.status === 'failed') && (
                        <Button
                          variant="secondary"
                          size="sm"
                          disabled={syncing}
                          onClick={() => void retryRecord(record.id)}
                        >
                          Retry
                        </Button>
                      )}
                    </td>
                  </tr>
                ))}
              </tbody>
            </table>
          </div>
        )}
      </Card>
    </div>
  );
};
