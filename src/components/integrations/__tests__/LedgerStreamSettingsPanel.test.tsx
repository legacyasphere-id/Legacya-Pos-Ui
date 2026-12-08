import React from 'react';
import { beforeEach, describe, expect, it, vi } from 'vitest';
import { fireEvent, render, screen, waitFor } from '@testing-library/react';
import { LedgerStreamSettingsPanel } from '../LedgerStreamSettingsPanel';
import { useLedgerStreamStore } from '../../../store/ledgerStream.store';

describe('LedgerStreamSettingsPanel', () => {
  beforeEach(() => {
    vi.restoreAllMocks();
    useLedgerStreamStore.getState().resetStoreForTests();
  });

  it('renders empty state initially and streams a test sale event into the outbox table', async () => {
    vi.spyOn(globalThis, 'fetch').mockResolvedValueOnce(
      new globalThis.Response(
        JSON.stringify({
          status: 'processed',
          inbox_id: '01JINBOX99',
          journal_entry_id: '01JJOURNAL99',
        }),
        { status: 201, headers: { 'Content-Type': 'application/json' } },
      ),
    );

    useLedgerStreamStore.getState().updateConfig({
      enabled: true,
      ledgerUrl: 'http://127.0.0.1:8000',
      tenantId: '01JEXTENANT000000000000099',
      signingSecret: 'lgs_ui_test_secret',
    });

    render(<LedgerStreamSettingsPanel />);

    expect(screen.getByText('No stream events yet')).toBeInTheDocument();

    fireEvent.click(screen.getByRole('button', { name: /Send Test Sale Event/i }));

    await waitFor(() => {
      expect(screen.getByText('pos.sale.completed')).toBeInTheDocument();
      expect(screen.getByText('processed')).toBeInTheDocument();
      expect(screen.getByText('01JJOURNAL99')).toBeInTheDocument();
    });
  });

  it('displays explicit error banner with retry CTA when Ledger rejects or fails delivery', async () => {
    vi.spyOn(globalThis, 'fetch').mockResolvedValueOnce(
      new globalThis.Response(
        JSON.stringify({ message: 'Invalid HMAC-SHA256 stream signature.' }),
        {
          status: 401,
          headers: { 'Content-Type': 'application/json' },
        },
      ),
    );

    useLedgerStreamStore.getState().updateConfig({
      enabled: true,
      ledgerUrl: 'http://127.0.0.1:8000',
      tenantId: '01JEXTENANT000000000000099',
      signingSecret: 'lgs_wrong_secret',
    });

    render(<LedgerStreamSettingsPanel />);

    fireEvent.click(screen.getByRole('button', { name: /Send Test Sale Event/i }));

    await waitFor(() => {
      expect(screen.getByRole('alert')).toHaveTextContent('Invalid HMAC-SHA256 stream signature.');
      expect(screen.getByText('failed')).toBeInTheDocument();
    });
  });
});
