/**
 * transactionModalPermissionProps.typecheck.tsx — EPIC-05-TRACE-UNIT-001-R6-R2
 * controller review: compile-time proof that `TransactionModal`'s
 * `canStockIn`/`canStockOut`/`canAdjust` props are REQUIRED. A permission
 * mirror that fails OPEN when a prop is merely forgotten (the pre-review
 * `= true` defaults) silently shows an operation the backend will 403 on;
 * failing the BUILD instead is the fail-closed behavior the review asked for.
 *
 * This file proves, at compile time only, that:
 *   - a <TransactionModal> omitting any of the three props does NOT
 *     typecheck (guarded by `@ts-expect-error`; if the call stopped being an
 *     error — e.g. a future refactor reintroduces a default — tsc itself
 *     fails the build with "Unused '@ts-expect-error' directive")
 *   - a call supplying all three, explicitly, DOES typecheck
 *
 * Deliberately NOT a `tsx`-runnable `.test.ts`/`.test.tsx` — same pattern and
 * rationale as `src/services/__tests__/imagingRequestServiceContract.typecheck.ts`:
 * this file is never imported or executed anywhere; its functions are
 * declared and exported only so the TypeScript compiler retains and checks
 * their bodies. Coverage comes entirely from `tsc -b` / `npm run build`,
 * which already includes all of `src` (tsconfig.json's `include`) — no new
 * script or test framework needed.
 */

import { TransactionModal } from '../../Inventory';
import type { InventoryItem } from '../../../components/inventory/inventoryItemShared';

const item = {} as InventoryItem;
const noop = async () => {};
const noopClose = () => {};

// Valid — must typecheck cleanly (no @ts-expect-error above this one).
export function assertFullyPassedCallTypechecks() {
  return (
    <TransactionModal
      item={item}
      onSave={noop}
      onClose={noopClose}
      canStockIn={false}
      canStockOut={false}
      canAdjust={false}
    />
  );
}

// Invalid — each must fail to typecheck, proving no permission prop has a
// fail-open default and none of the three is optional.
export function assertOmittingAllThreePermissionPropsFailsTypecheck() {
  // @ts-expect-error — canStockIn, canStockOut and canAdjust are all required
  return <TransactionModal item={item} onSave={noop} onClose={noopClose} />;
}

export function assertOmittingCanStockInFailsTypecheck() {
  return (
    // @ts-expect-error — canStockIn is required
    <TransactionModal item={item} onSave={noop} onClose={noopClose} canStockOut={false} canAdjust={false} />
  );
}

export function assertOmittingCanStockOutFailsTypecheck() {
  return (
    // @ts-expect-error — canStockOut is required
    <TransactionModal item={item} onSave={noop} onClose={noopClose} canStockIn={false} canAdjust={false} />
  );
}

export function assertOmittingCanAdjustFailsTypecheck() {
  return (
    // @ts-expect-error — canAdjust is required
    <TransactionModal item={item} onSave={noop} onClose={noopClose} canStockIn={false} canStockOut={false} />
  );
}
