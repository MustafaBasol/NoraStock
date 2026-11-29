/**
 * consumeLinkage.vitest.test.ts — MyCustody consume modal: the optional external-reference state helpers.
 */
import { describe, it, expect } from 'vitest';
import {
  EMPTY_CONSUME_LINKAGE,
  EXTERNAL_GROUP_REF_MAX,
  EXTERNAL_REF_ID_MAX,
  EXTERNAL_REF_TYPE_MAX,
  consumeLinkageBody,
  externalRefIncomplete,
} from '../consumeLinkage';

describe('consumeLinkageBody', () => {
  it('an empty state serialises to all-null (never empty strings)', () => {
    expect(consumeLinkageBody(EMPTY_CONSUME_LINKAGE)).toEqual({ externalRefType: null, externalRefId: null, externalGroupRef: null });
  });

  it('trims whitespace and turns whitespace-only values into null', () => {
    expect(consumeLinkageBody({ externalRefType: '  ticket ', externalRefId: '   ', externalGroupRef: ' g1 ' })).toEqual({
      externalRefType: 'ticket',
      externalRefId: null,
      externalGroupRef: 'g1',
    });
  });

  it('caps every field at its documented length', () => {
    const body = consumeLinkageBody({
      externalRefType: 't'.repeat(EXTERNAL_REF_TYPE_MAX + 10),
      externalRefId: 'i'.repeat(EXTERNAL_REF_ID_MAX + 10),
      externalGroupRef: 'g'.repeat(EXTERNAL_GROUP_REF_MAX + 10),
    });
    expect(body.externalRefType).toHaveLength(EXTERNAL_REF_TYPE_MAX);
    expect(body.externalRefId).toHaveLength(EXTERNAL_REF_ID_MAX);
    expect(body.externalGroupRef).toHaveLength(EXTERNAL_GROUP_REF_MAX);
  });

  it('carries no patient / treatment / appointment key by construction', () => {
    expect(Object.keys(consumeLinkageBody(EMPTY_CONSUME_LINKAGE)).sort()).toEqual(['externalGroupRef', 'externalRefId', 'externalRefType']);
  });
});

describe('externalRefIncomplete', () => {
  it('an id without a type is incomplete', () => {
    expect(externalRefIncomplete({ ...EMPTY_CONSUME_LINKAGE, externalRefId: 'X-1' })).toBe(true);
  });
  it('a type alone, a full pair, or nothing is complete', () => {
    expect(externalRefIncomplete({ ...EMPTY_CONSUME_LINKAGE, externalRefType: 'job' })).toBe(false);
    expect(externalRefIncomplete({ ...EMPTY_CONSUME_LINKAGE, externalRefType: 'job', externalRefId: 'X-1' })).toBe(false);
    expect(externalRefIncomplete(EMPTY_CONSUME_LINKAGE)).toBe(false);
  });
  it('a whitespace-only id does not count as provided', () => {
    expect(externalRefIncomplete({ ...EMPTY_CONSUME_LINKAGE, externalRefId: '   ' })).toBe(false);
  });
});
