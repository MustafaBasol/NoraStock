/**
 * stockOutSourceSelection.ts — EPIC-05-TRACE-UNIT-001-R6, pure helpers for the
 * stock-movement modal's physical-source half. No React, no API import, so the
 * exactness rule is unit-testable and shared by the selector and the modal.
 */

const EPSILON = 1e-9;

/** Σ selected identity quantity + typed unlabeled quantity === the removed quantity, to a float epsilon. */
export function selectionIsComplete(selectedQuantity: number, unlabeledQuantity: number, requiredQuantity: number): boolean {
  return Math.abs(selectedQuantity + unlabeledQuantity - requiredQuantity) <= EPSILON;
}

/** Mirrors CUSTODY_LIST_LIMIT server-side — the out-sources list is capped the same way. */
export const OUT_SOURCES_LIST_LIMIT = 200;
