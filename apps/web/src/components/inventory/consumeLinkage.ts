/**
 * consumeLinkage.ts — MyCustody consume modal: the optional "external reference"
 * state. Standalone NoraStock has no patient / appointment / treatment records,
 * so a consumption may carry a free-text reference to whatever the customer
 * consumed the stock FOR (a work order, a ticket, a job, an external-system
 * record): `externalRefType` (what kind of record), `externalRefId` (its id) and
 * `externalGroupRef` (a grouping key tying several consumptions together).
 * All three are optional, trimmed and length-bounded; the server stays
 * authoritative on validation.
 */

export interface ConsumeLinkageState {
  externalRefType: string;
  externalRefId: string;
  externalGroupRef: string;
}

export const EMPTY_CONSUME_LINKAGE: ConsumeLinkageState = {
  externalRefType: '',
  externalRefId: '',
  externalGroupRef: '',
};

export const EXTERNAL_REF_TYPE_MAX = 40;
export const EXTERNAL_REF_ID_MAX = 120;
export const EXTERNAL_GROUP_REF_MAX = 120;

/** An id or group reference is meaningless without a type to interpret it. */
export function externalRefIncomplete(state: ConsumeLinkageState): boolean {
  return state.externalRefId.trim() !== '' && state.externalRefType.trim() === '';
}

/** Request-body fragment: trimmed values, `null` for blanks (never `''`). */
export function consumeLinkageBody(state: ConsumeLinkageState): {
  externalRefType: string | null;
  externalRefId: string | null;
  externalGroupRef: string | null;
} {
  const norm = (v: string, max: number) => {
    const t = v.trim().slice(0, max);
    return t === '' ? null : t;
  };
  return {
    externalRefType: norm(state.externalRefType, EXTERNAL_REF_TYPE_MAX),
    externalRefId: norm(state.externalRefId, EXTERNAL_REF_ID_MAX),
    externalGroupRef: norm(state.externalGroupRef, EXTERNAL_GROUP_REF_MAX),
  };
}
