/**
 * Gs1PackageDetails.tsx — EPIC-05-GS1-UDI-001.
 *
 * The read-only "here is what the package says" block: GTIN, lot, manufacture
 * date, expiry date, serial. Rendered wherever a scan produced GS1 data — the
 * single-scan result card, the running-list row, and the receive/mapping
 * confirmation modals — so the operator sees the SAME decoded values at every
 * step and can compare them against the box in their hand before confirming.
 *
 * Deliberately display-only: it holds no state, fires no request, and offers
 * no way to edit a decoded value. The package is the source of truth for lot
 * identity; anything an operator could retype here would be a traceability
 * record that no longer matches the physical unit.
 */

import { useTranslation } from 'react-i18next';
import { gs1DisplayRows } from './gs1Scan';
import type { Gs1Parsed } from './inventoryApiTypes';

export default function Gs1PackageDetails({
  parsed,
  className,
}: {
  parsed: Gs1Parsed | null | undefined;
  className?: string;
}) {
  const { t } = useTranslation(['inventory', 'common']);
  const rows = gs1DisplayRows(parsed);
  if (rows.length === 0) return null;

  return (
    <div
      data-testid="gs1-package-details"
      className={`rounded-lg bg-gray-50 dark:bg-gray-800/60 p-3 space-y-1 ${className ?? ''}`}
    >
      <p className="text-[11px] font-semibold uppercase tracking-wide text-gray-500 dark:text-gray-400">
        {t('inventory:scan.gs1.sectionTitle')}
      </p>
      <dl className="grid grid-cols-[auto_1fr] gap-x-3 gap-y-0.5">
        {rows.map((row) => (
          <div key={row.key} className="contents">
            <dt className="text-xs text-gray-500 dark:text-gray-400">{t(row.key)}</dt>
            <dd
              data-testid={`gs1-field-${row.key.split('.').pop()}`}
              className="text-xs font-mono text-gray-900 dark:text-white break-all"
            >
              {row.value}
            </dd>
          </div>
        ))}
      </dl>
      {parsed?.unsupportedAi && (
        <p className="text-[11px] text-amber-600 dark:text-amber-400">
          {t('inventory:scan.gs1.unsupportedAi', { ai: parsed.unsupportedAi })}
        </p>
      )}
    </div>
  );
}
