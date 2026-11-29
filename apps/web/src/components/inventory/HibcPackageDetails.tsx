/**
 * HibcPackageDetails.tsx — EPIC-05-AIDC-001E.
 *
 * The HIBC/HIBCC sibling of Gs1PackageDetails.tsx: the read-only "here is
 * what the package says" block for a decoded HIBC message — LIC, product/
 * catalog number, unit-of-measure, lot, serial, expiry (R1), and now (R2) an
 * optional manufacture date and package quantity. Kept as its OWN component
 * rather than folded into Gs1PackageDetails: the two standards decode
 * different facts (HIBC has no GTIN — see server/src/services/inventory/
 * hibc.ts's THE BLOCKER), so a shared component would need a union prop and
 * internal branching for no reuse benefit. Rendered
 * wherever a scan produced HIBC data — the
 * single-scan result card, the running-list row, and the receive
 * confirmation modal — mirroring exactly where Gs1PackageDetails renders,
 * so an operator sees the SAME decoded values at every step regardless of
 * which standard the package used.
 *
 * Deliberately display-only, matching Gs1PackageDetails: no state, no
 * request, no way to edit a decoded value.
 */

import { useTranslation } from 'react-i18next';
import { hibcDisplayRows } from './gs1Scan';
import type { HibcParsed } from './inventoryApiTypes';

export default function HibcPackageDetails({
  parsed,
  className,
}: {
  parsed: HibcParsed | null | undefined;
  className?: string;
}) {
  const { t } = useTranslation(['inventory', 'common']);
  const rows = hibcDisplayRows(parsed);
  if (rows.length === 0) return null;

  return (
    <div
      data-testid="hibc-package-details"
      className={`rounded-lg bg-gray-50 dark:bg-gray-800/60 p-3 space-y-1 ${className ?? ''}`}
    >
      <p className="text-[11px] font-semibold uppercase tracking-wide text-gray-500 dark:text-gray-400">
        {t('inventory:scan.hibc.sectionTitle')}
      </p>
      <dl className="grid grid-cols-[auto_1fr] gap-x-3 gap-y-0.5">
        {rows.map((row) => (
          <div key={row.key} className="contents">
            <dt className="text-xs text-gray-500 dark:text-gray-400">{t(row.key)}</dt>
            <dd
              data-testid={`hibc-field-${row.key.split('.').pop()}`}
              className="text-xs font-mono text-gray-900 dark:text-white break-all"
            >
              {row.value}
            </dd>
          </div>
        ))}
      </dl>
    </div>
  );
}
