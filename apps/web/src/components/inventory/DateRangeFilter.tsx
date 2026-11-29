/**
 * DateRangeFilter.tsx — EPIC-05-UX-CONV-002. One cohesive date-range control
 * replacing the two bare `<input type="date">` boxes the inventory reports
 * used to sit behind.
 *
 * All calendar arithmetic lives in utils/dateRangePresets.ts, which is pure
 * and exhaustively tested; this file is only the popover. In particular the
 * component NEVER derives a day string from `toISOString()` — see that
 * module's header for the off-by-one that avoids.
 *
 * The native date inputs are kept INSIDE the popover rather than replaced by
 * a hand-rolled month grid. They are keyboard-accessible, localized by the
 * platform, and correct on mobile for free; a bespoke calendar would be a
 * large surface to get wrong for no gain the presets do not already deliver.
 * The improvement the task asked for is the cohesion — one control, one
 * summary, five presets — not a from-scratch calendar widget.
 *
 * A range is only committed on "Uygula" (or on picking a preset), so dragging
 * a half-typed year through the inputs never fires five report requests.
 */

import { useEffect, useRef, useState } from 'react';
import { useTranslation } from 'react-i18next';
import { CalendarRange, ChevronDown } from 'lucide-react';
import {
  DATE_RANGE_PRESETS,
  matchPreset,
  normalizeRange,
  resolvePreset,
  type DateRange,
  type DateRangePreset,
} from '../../utils/dateRangePresets';

interface Props {
  value: DateRange;
  onChange: (range: DateRange) => void;
  /** Rendered on the trigger, e.g. a clinic-formatted "1 Ağu – 31 Ağu". */
  formatDay?: (day: string) => string;
  disabled?: boolean;
  className?: string;
}

export default function DateRangeFilter({ value, onChange, formatDay, disabled, className }: Props) {
  const { t } = useTranslation(['inventory', 'common']);
  const [open, setOpen] = useState(false);
  const [draft, setDraft] = useState<DateRange>(value);
  const rootRef = useRef<HTMLDivElement | null>(null);

  // Keep the draft in step when the range changes from outside (a URL
  // back-navigation, or a preset chip elsewhere on the page).
  useEffect(() => { setDraft(value); }, [value.from, value.to]);

  useEffect(() => {
    if (!open) return;
    const onPointerDown = (event: MouseEvent) => {
      if (rootRef.current && !rootRef.current.contains(event.target as Node)) setOpen(false);
    };
    document.addEventListener('mousedown', onPointerDown);
    return () => document.removeEventListener('mousedown', onPointerDown);
  }, [open]);

  const activePreset = matchPreset(value);
  const show = (day: string) => (formatDay ? formatDay(day) : day);

  const applyPreset = (preset: DateRangePreset) => {
    const range = resolvePreset(preset);
    setDraft(range);
    onChange(range);
    setOpen(false);
  };

  const applyDraft = () => {
    onChange(normalizeRange(draft));
    setOpen(false);
  };

  return (
    <div ref={rootRef} className={`relative ${className ?? ''}`}>
      <button
        type="button"
        disabled={disabled}
        onClick={() => setOpen((o) => !o)}
        aria-expanded={open}
        aria-haspopup="dialog"
        className="flex items-center gap-2 border border-gray-300 dark:border-gray-600 rounded-lg px-3 py-2 text-sm bg-white dark:bg-gray-700 text-gray-900 dark:text-white disabled:opacity-50"
      >
        <CalendarRange size={16} className="text-gray-400 shrink-0" />
        <span className="truncate">
          {activePreset
            ? t(`inventory:shared.dateRange.presets.${activePreset}`)
            : `${show(value.from)} – ${show(value.to)}`}
        </span>
        <ChevronDown size={14} className="text-gray-400 shrink-0" />
      </button>

      {open && (
        <div
          role="dialog"
          aria-label={t('inventory:shared.dateRange.label')}
          className="absolute z-50 mt-1 w-[19rem] rounded-lg border border-gray-200 dark:border-gray-600 bg-white dark:bg-gray-800 shadow-lg p-3 space-y-3"
        >
          <div className="flex flex-wrap gap-1.5">
            {DATE_RANGE_PRESETS.map((preset) => (
              <button
                key={preset}
                type="button"
                onClick={() => applyPreset(preset)}
                className={`px-2.5 py-1 text-xs rounded-full border ${
                  activePreset === preset
                    ? 'bg-blue-600 border-blue-600 text-white'
                    : 'border-gray-200 dark:border-gray-600 text-gray-600 dark:text-gray-300 hover:bg-gray-50 dark:hover:bg-gray-700'
                }`}
              >
                {t(`inventory:shared.dateRange.presets.${preset}`)}
              </button>
            ))}
          </div>

          <div className="grid grid-cols-2 gap-2">
            <label className="flex flex-col text-xs text-gray-500 dark:text-gray-400">
              {t('inventory:shared.dateRange.from')}
              <input
                type="date"
                value={draft.from}
                max={draft.to}
                onChange={(e) => setDraft((d) => ({ ...d, from: e.target.value }))}
                className="mt-1 border border-gray-300 dark:border-gray-600 rounded-lg px-2 py-1.5 text-sm bg-white dark:bg-gray-700 text-gray-900 dark:text-white"
              />
            </label>
            <label className="flex flex-col text-xs text-gray-500 dark:text-gray-400">
              {t('inventory:shared.dateRange.to')}
              <input
                type="date"
                value={draft.to}
                min={draft.from}
                onChange={(e) => setDraft((d) => ({ ...d, to: e.target.value }))}
                className="mt-1 border border-gray-300 dark:border-gray-600 rounded-lg px-2 py-1.5 text-sm bg-white dark:bg-gray-700 text-gray-900 dark:text-white"
              />
            </label>
          </div>

          <div className="flex justify-end gap-2">
            <button
              type="button"
              onClick={() => { setDraft(value); setOpen(false); }}
              className="px-3 py-1.5 text-xs rounded-lg border border-gray-300 dark:border-gray-600 text-gray-600 dark:text-gray-300"
            >
              {t('common:cancel')}
            </button>
            <button
              type="button"
              onClick={applyDraft}
              className="px-3 py-1.5 text-xs rounded-lg bg-blue-600 text-white hover:bg-blue-700"
            >
              {t('inventory:shared.dateRange.apply')}
            </button>
          </div>
        </div>
      )}
    </div>
  );
}
