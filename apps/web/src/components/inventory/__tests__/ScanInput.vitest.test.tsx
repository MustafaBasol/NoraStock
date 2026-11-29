/**
 * ScanInput.vitest.test.tsx — the keyboard-wedge scan surface: auto-focus,
 * Enter-terminated submission, burst vs. slow-typing classification, and
 * that focus is reclaimed after a scan without the user clicking back in.
 *
 * Follows the pattern in PatientEmergencyContactsPanel.vitest.test.tsx.
 */

import { describe, it, expect, vi, beforeEach, afterEach } from 'vitest';
import { render, screen, fireEvent, waitFor } from '@testing-library/react';
import React from 'react';
import ScanInput from '../ScanInput';

vi.mock('react-i18next', () => ({
  useTranslation: () => ({ t: (key: string, opts?: any) => (opts?.code ? `${key}:${opts.code}` : key) }),
}));

function getInput(): HTMLInputElement {
  return screen.getByTestId('scan-input') as HTMLInputElement;
}

/** Types `code` as a sequence of keydown events spaced `intervalMs` apart (mocked clock). */
function typeCode(input: HTMLInputElement, code: string, intervalMs: number, startAt = 1000) {
  let now = startAt;
  const nowSpy = vi.spyOn(performance, 'now');
  for (const ch of code) {
    nowSpy.mockReturnValue(now);
    fireEvent.keyDown(input, { key: ch });
    now += intervalMs;
  }
  fireEvent.keyDown(input, { key: 'Enter' });
  nowSpy.mockRestore();
}

describe('ScanInput', () => {
  beforeEach(() => {
    vi.useRealTimers();
  });

  afterEach(() => {
    vi.restoreAllMocks();
  });

  it('auto-focuses the field on mount', async () => {
    render(<ScanInput onScan={vi.fn()} />);
    await waitFor(() => expect(getInput()).toHaveFocus());
  });

  it('submits on Enter with the accumulated code and clears the field', async () => {
    const onScan = vi.fn();
    render(<ScanInput onScan={onScan} />);
    const input = getInput();
    typeCode(input, '8690123456789', 5);
    await waitFor(() => expect(onScan).toHaveBeenCalledTimes(1));
    expect(onScan).toHaveBeenCalledWith('8690123456789', { isBurst: true });
    expect(input.value).toBe('');
  });

  it('classifies a fast (scanner-speed) sequence as a burst', async () => {
    const onScan = vi.fn();
    render(<ScanInput onScan={onScan} />);
    typeCode(getInput(), 'SN-00123', 3);
    await waitFor(() => expect(onScan).toHaveBeenCalledWith('SN-00123', { isBurst: true }));
  });

  it('classifies a slow (human-typed) sequence as not a burst, but still submits', async () => {
    const onScan = vi.fn();
    render(<ScanInput onScan={onScan} />);
    typeCode(getInput(), 'SN-00123', 250);
    await waitFor(() => expect(onScan).toHaveBeenCalledWith('SN-00123', { isBurst: false }));
  });

  it('pressing Enter on an empty field does not call onScan', () => {
    const onScan = vi.fn();
    render(<ScanInput onScan={onScan} />);
    fireEvent.keyDown(getInput(), { key: 'Enter' });
    expect(onScan).not.toHaveBeenCalled();
  });

  describe('EPIC-05-AIDC-001E-R5 — the buffered code reaches onScan VERBATIM, including a legal HIBC SPACE check character', () => {
    /** Same fixture as server/src/tests/inventoryHibcDecoder.test.ts's SPACE_CHECKSUM_FIXTURE. */
    const HIBC_SPACE_FIXTURE = '+A123PCN7 ';

    it('a real HIBC message whose final character is a genuine Modulo-43 SPACE check character is submitted unmodified', async () => {
      const onScan = vi.fn();
      render(<ScanInput onScan={onScan} />);
      typeCode(getInput(), HIBC_SPACE_FIXTURE, 5);
      await waitFor(() => expect(onScan).toHaveBeenCalledTimes(1));
      expect(onScan).toHaveBeenCalledWith(HIBC_SPACE_FIXTURE, { isBurst: true });
    });

    it('Enter itself is never part of the payload — only the buffered printable characters are', async () => {
      const onScan = vi.fn();
      render(<ScanInput onScan={onScan} />);
      typeCode(getInput(), HIBC_SPACE_FIXTURE, 5);
      await waitFor(() => expect(onScan).toHaveBeenCalledTimes(1));
      const [submitted] = onScan.mock.calls[0];
      expect(submitted).not.toMatch(/[\r\n]/);
      expect(submitted.length).toBe(HIBC_SPACE_FIXTURE.length);
    });

    it('an ordinary barcode with no leading/trailing whitespace is unaffected', async () => {
      const onScan = vi.fn();
      render(<ScanInput onScan={onScan} />);
      typeCode(getInput(), '8690123456789', 5);
      await waitFor(() => expect(onScan).toHaveBeenCalledWith('8690123456789', { isBurst: true }));
    });

    it('a whitespace-only submission (e.g. an accidental Space then Enter) does not create a bogus scan', () => {
      const onScan = vi.fn();
      render(<ScanInput onScan={onScan} />);
      const input = getInput();
      fireEvent.keyDown(input, { key: ' ' });
      fireEvent.keyDown(input, { key: ' ' });
      fireEvent.keyDown(input, { key: 'Enter' });
      expect(onScan).not.toHaveBeenCalled();
    });

    it('manual slow typing of the same SPACE-terminated HIBC message still submits on Enter, unmodified', async () => {
      const onScan = vi.fn();
      render(<ScanInput onScan={onScan} />);
      typeCode(getInput(), HIBC_SPACE_FIXTURE, 250);
      await waitFor(() => expect(onScan).toHaveBeenCalledWith(HIBC_SPACE_FIXTURE, { isBurst: false }));
    });
  });

  it('reclaims focus after blur (simulating a click elsewhere in the list) without the user clicking back in', async () => {
    render(
      <div>
        <ScanInput onScan={vi.fn()} />
        <button>elsewhere</button>
      </div>,
    );
    const input = getInput();
    await waitFor(() => expect(input).toHaveFocus());

    screen.getByText('elsewhere').focus();
    fireEvent.blur(input);

    await waitFor(() => expect(input).toHaveFocus(), { timeout: 1000 });
  });

  it('does not auto-focus when disabled', () => {
    render(<ScanInput onScan={vi.fn()} disabled />);
    expect(getInput()).toBeDisabled();
    expect(getInput()).not.toHaveFocus();
  });

  describe('EPIC-05-PROD-REMEDIATION-BATCH-002 (Defect A) — reclaimFocusOnBlur', () => {
    it('reclaimFocusOnBlur={false} does not steal focus back after the operator clicks another field', async () => {
      render(
        <div>
          <ScanInput onScan={vi.fn()} reclaimFocusOnBlur={false} />
          <input aria-label="quantity" />
        </div>,
      );
      const input = getInput();
      await waitFor(() => expect(input).toHaveFocus());

      const quantity = screen.getByLabelText('quantity');
      quantity.focus();
      fireEvent.blur(input);

      // Give the (disabled) reclaim timer a chance to fire if it incorrectly ran.
      await new Promise((r) => setTimeout(r, 100));
      expect(quantity).toHaveFocus();
      expect(input).not.toHaveFocus();
    });

    it('reclaimFocusOnBlur={false} still auto-focuses once on mount', async () => {
      render(<ScanInput onScan={vi.fn()} reclaimFocusOnBlur={false} />);
      await waitFor(() => expect(getInput()).toHaveFocus());
    });

    it('reclaimFocusOnBlur={false} still scans normally when the field is explicitly clicked/focused', async () => {
      const onScan = vi.fn();
      render(<ScanInput onScan={onScan} reclaimFocusOnBlur={false} />);
      const input = getInput();
      input.focus();
      typeCode(input, '8690123456789', 5);
      await waitFor(() => expect(onScan).toHaveBeenCalledWith('8690123456789', { isBurst: true }));
    });

    it('defaults to true (unchanged reclaim behavior) when the prop is omitted', async () => {
      render(
        <div>
          <ScanInput onScan={vi.fn()} />
          <button>elsewhere</button>
        </div>,
      );
      const input = getInput();
      await waitFor(() => expect(input).toHaveFocus());

      screen.getByText('elsewhere').focus();
      fireEvent.blur(input);

      await waitFor(() => expect(input).toHaveFocus(), { timeout: 1000 });
    });
  });
});
