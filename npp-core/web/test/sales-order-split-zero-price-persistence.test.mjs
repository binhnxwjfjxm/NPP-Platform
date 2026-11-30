import test from 'node:test';
import assert from 'node:assert/strict';
import { readFile } from 'node:fs/promises';
import { runInNewContext } from 'node:vm';

const read = (path) => readFile(new URL(`../${path}`, import.meta.url), 'utf8');

test('Công Ty Ra đơn: giữ đúng dòng giá 0 khi lưu và mở lại sau Tách dòng', async () => {
  const [form, types] = await Promise.all([
    read('app/sales/sales-orders/SalesOrderCommercialForm.tsx'),
    read('lib/sales-order-types.ts'),
  ]);
  assert.match(form, /manualUnitPriceMinor: line.priceSource === 'MANUAL_OVERRIDE' \? line.unitPrice : ''/);
  assert.match(form, /clientLineId: crypto.randomUUID\(\)/);
  assert.match(form, /resetManualPrice: false,[\s\S]*?baseUnitPriceMinor: '0'/);
  assert.match(form, /props.mode !== 'create' && savedLineIds.has\(line.clientLineId\)/);
  assert.match(form, /sourceLineId: line.clientLineId/);
  assert.match(form, /line\.resetManualPrice && \(committedLineIdsRef\.current\.has\(line\.clientLineId\)/);
  assert.match(form, /resetManualPrice: true,[\s\S]*?\} : line\)\);/);
  assert.match(form, /resetManualPrice: value === ''/);
  assert.match(types, /export type SalesOrderLineDraft = \{[\s\S]*?resetManualPrice\?: boolean;/);
});

// Execute the actual payload identity spreads, not a duplicate implementation.
test('committed IDs survive invalidated prices and reset targets the current row', async () => {
  const form = await read('app/sales/sales-orders/SalesOrderCommercialForm.tsx');
  const start = form.indexOf('...(props.mode !== \'create\' && savedLineIds.has(line.clientLineId)');
  const end = form.indexOf('// For an unchanged automatic row', start);
  assert.ok(start > 0 && end > start);
  const spreads = form.slice(start, end);
  const evaluate = (line, { committed = true, entries = [], original = [], refreshed = [], mode = 'draft' } = {}) => {
    const result = runInNewContext(`({${spreads}})`, {
      line, props: { mode }, savedLineIds: new Set(original),
      committedDraftRef: { current: committed ? {} : null },
      committedLineIdsRef: { current: new Map(entries) },
      refreshedCommittedPriceIdsRef: { current: new Set(refreshed) },
    });
    return { ...result };
  };
  const entries = [['paid', 'paid-v2'], ['zero', 'zero-v2'], ['new', 'new-v2']];
  const base = { entries, original: ['paid', 'zero', 'removed'] };
  assert.deepEqual(evaluate({ clientLineId: 'zero', savedUnitPriceMinor: null, manualUnitPriceMinor: '0' }, base), { sourceLineId: 'zero-v2' });
  assert.deepEqual(evaluate({ clientLineId: 'paid', savedUnitPriceMinor: '40000' }, base), { sourceLineId: 'paid-v2' });
  assert.deepEqual(evaluate({ clientLineId: 'zero', savedUnitPriceMinor: null }, { ...base, entries: [['zero', 'zero-v3']] }), { sourceLineId: 'zero-v3' });
  assert.deepEqual(evaluate({ clientLineId: 'new', resetManualPrice: true }, { ...base, mode: 'create' }), { sourceLineId: 'new-v2', resetManualPrice: true });
  assert.deepEqual(evaluate({ clientLineId: 'removed', savedUnitPriceMinor: '0' }, base), {});
  assert.deepEqual(evaluate({ clientLineId: 'zero', resetManualPrice: true }, { committed: false, original: ['zero'] }), { sourceLineId: 'zero', resetManualPrice: true });
  assert.deepEqual(evaluate({ clientLineId: 'unsaved', resetManualPrice: true }, base), {});
  const afterMismatch = { ...base, refreshed: ['new'] };
  assert.deepEqual(evaluate({ clientLineId: 'new', savedUnitPriceMinor: null }, afterMismatch), {});
  assert.deepEqual(evaluate({ clientLineId: 'paid', savedUnitPriceMinor: '40000' }, afterMismatch), { sourceLineId: 'paid-v2' });
  assert.deepEqual(evaluate({ clientLineId: 'new', manualUnitPriceMinor: '0' }, afterMismatch), { sourceLineId: 'new-v2' });
  assert.deepEqual(evaluate({ clientLineId: 'new', resetManualPrice: true }, afterMismatch), { sourceLineId: 'new-v2', resetManualPrice: true });
});

// Execute the actual mismatch invalidation loop; it must not drop manual provenance.
test('price mismatch invalidates only refreshed automatic committed snapshots', async () => {
  const form = await read('app/sales/sales-orders/SalesOrderCommercialForm.tsx');
  const start = form.indexOf('for (const line of changedLines) {');
  const end = form.indexOf('const effectiveAt', start);
  assert.ok(start > 0 && end > start);
  const refreshed = new Set();
  const committed = new Map([['auto', 'auto-v2'], ['zero', 'zero-v2'], ['reset', 'reset-v2'], ['untouched', 'untouched-v2']]);
  runInNewContext(form.slice(start, end), {
    changedLines: [{ clientLineId: 'auto', manualUnitPriceMinor: '' }, { clientLineId: 'zero', manualUnitPriceMinor: '0' }, { clientLineId: 'reset', resetManualPrice: true }, { clientLineId: 'new' }],
    committedLineIdsRef: { current: committed },
    refreshedCommittedPriceIdsRef: { current: refreshed },
  });
  assert.deepEqual([...refreshed], ['auto']);
  assert.equal(committed.size, 4);
  assert.match(form, /committedLineIdsRef\.current = ids;\s*refreshedCommittedPriceIdsRef\.current\.clear\(\);/);
});
