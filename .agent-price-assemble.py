from pathlib import Path

def replace(path, old, new, count=1):
    p=Path(path); text=p.read_text()
    assert text.count(old)==count, f'{path}: expected {count} matches, got {text.count(old)} for {old[:80]!r}'
    p.write_text(text.replace(old,new))

api='npp-core/api'
web='npp-core/web'
form=f'{web}/app/sales/sales-orders/SalesOrderCommercialForm.tsx'
helper=f'{api}/src/services/sales-order-saved-price.js'
replace(helper,
    '  return markers.length === 1 && markers[0].fingerprint === signature(version, line);',
    '  const fingerprint = signature(version, line);\n  return fingerprint !== null && markers.length === 1 && markers[0].fingerprint === fingerprint;')
replace(f'{api}/src/db/repositories/sales-order-commercial.js',
    '        AND source.sales_order_id = $2\n        AND source.version_number = $3',
    '        AND source.sales_order_id = target.sales_order_id\n        AND source.version_number = $3')
replace(f'{api}/src/services/sales-order.js',
    '      input.expectedSystemUnitPriceMinor !== undefined\n      && String(input.expectedSystemUnitPriceMinor) !== reviewedSystemPrice',
    '      input.expectedSystemUnitPriceMinor !== undefined\n      && !saved?.manualOverride\n      && String(input.expectedSystemUnitPriceMinor) !== reviewedSystemPrice')
replace(f'{api}/src/services/sales-order.js',
    '      input.expectedPricingFingerprint\n      && String(input.expectedPricingFingerprint) !== fingerprint',
    '      input.expectedPricingFingerprint\n      && !saved?.manualOverride\n      && String(input.expectedPricingFingerprint) !== fingerprint')
replace(form, '  const [priceChangeAcknowledged, setPriceChangeAcknowledged] = useState(false);\n', '')
replace(form, '        priceChangeAcknowledged,\n', '')
replace(form, '  const committedDraftRef = useRef<SalesOrder | null>(null);',
'''  const committedDraftRef = useRef<SalesOrder | null>(null);
  // A saved draft receives new row IDs. Keep UI identity stable but send the
  // actual committed IDs on a retry after confirmation failed.
  const committedLineIdsRef = useRef(new Map<string, string>());''')
replace(form,
'''        ...(props.mode !== 'create' && savedLineIds.has(line.clientLineId)
          ? { sourceLineId: line.clientLineId } : {}),''',
'''        ...(props.mode !== 'create' && savedLineIds.has(line.clientLineId)
          && !(committedDraftRef.current && line.savedUnitPriceMinor === null)
          ? { sourceLineId: line.clientLineId } : {}),
        ...(line.savedUnitPriceMinor !== null && committedLineIdsRef.current.has(line.clientLineId)
          ? { sourceLineId: committedLineIdsRef.current.get(line.clientLineId) } : {}),''')
replace(form, '      let draftPayload = payload();',
'      const submittedLines = [...linesRef.current].reverse();\n      let draftPayload = payload();')
replace(form, "      if (props.mode !== 'manual-edit') committedDraftRef.current = savedOrder;",
'''      if (props.mode !== 'manual-edit') {
        committedDraftRef.current = savedOrder;
        const committedVersion = savedOrder.versions?.find((item) => item.status === 'draft');
        const ids = new Map<string, string>();
        for (const savedLine of committedVersion?.lines ?? []) {
          const submitted = submittedLines[Number(savedLine.lineNumber) - 1];
          if (submitted && submitted.variantId === savedLine.variantId
            && compactQuantity(submitted.quantity) === compactQuantity(savedLine.quantity)) {
            ids.set(submitted.clientLineId, savedLine.id);
          }
        }
        committedLineIdsRef.current = ids;
      }''')
notice='Giá có thay đổi. Hãy kiểm tra dòng vừa sửa trước khi lưu; giá các dòng khác được giữ nguyên.'
p=Path(form); text=p.read_text()
start=text.index("      if (error instanceof SalesOrderUiError && error.code === 'SALES_PRICE_CHANGED') {")
end=text.index("      } else {\n        if (error instanceof SalesOrderUiError && !error.retryable)", start)
replacement='''      if (error instanceof SalesOrderUiError && error.code === 'SALES_PRICE_CHANGED') {
        setPricingMismatch('NOTICE');
        const details = error.details && typeof error.details === 'object'
          ? error.details as { line?: unknown; lines?: Array<{ line?: unknown }> } : {};
        const changedNumbers = new Set([
          details.line,
          ...(Array.isArray(details.lines) ? details.lines.map((item) => item?.line) : []),
        ].map(Number).filter((value) => Number.isSafeInteger(value) && value > 0));
        const canonicalLines = [...linesRef.current].reverse();
        // A failed Save is not consent to replace persisted prices. Refresh only
        // new/explicitly repriced lines, never unrelated saved rows (including 0).
        const changedLines = canonicalLines.filter((line, index) =>
          (line.savedUnitPriceMinor === null || line.resetManualPrice === true)
          && (changedNumbers.size === 0 || changedNumbers.has(index + 1)));
        setSaveKey(mutationKey(`sales-${props.mode}-save`));
        setConfirmKey(mutationKey(`sales-${props.mode}-confirm`));
        if (changedLines.length > 0) {
          const effectiveAt = new Date().toISOString();
          setPricingAt(effectiveAt);
          await repriceLines(changedLines, effectiveAt);
        }
        onError('NOTICE');
'''.replace('NOTICE',notice)
text=text[:start]+replacement+text[end:]
p.write_text(text)
replace(form, "  if (step.kind === 'HISTORY_REFERENCE')", "  if (step.kind === 'SAVED_LINE_PRICE') return 'Giá đã lưu';\n  if (step.kind === 'HISTORY_REFERENCE')")
replace(f'{web}/lib/sales-order-types.ts', "  kind: 'RESOLUTION' | 'BASE' | 'RULE' | 'SKIPPED' | 'MANUAL_OVERRIDE' | 'HISTORY_REFERENCE';", "  kind: 'RESOLUTION' | 'BASE' | 'RULE' | 'SKIPPED' | 'MANUAL_OVERRIDE' | 'HISTORY_REFERENCE' | 'SAVED_LINE_PRICE';")
contract=f'{api}/test/manual-delivery-quick-edit-contract.test.js'
replace(contract,
'''    ...payload, priceChangeAcknowledged: true,
  }, 2).ok, true);''',
'''    ...payload, priceChangeAcknowledged: true,
  }, 2).code, 'SALES_PRICE_CHANGED', 'global acknowledgement cannot change an untouched row');
  assert.equal(guardManualEditStoredPrices(original, revised, {
    ...payload, lines: [{ ...payload.lines[0], resetManualPrice: true }, payload.lines[1]],
  }, 2).ok, true, 'explicit per-line reset remains allowed');''')
replace(f'{web}/test/manual-delivery-lot2.test.mjs',
    '  assert.match(form, /priceChangeAcknowledged/);',
    '  assert.doesNotMatch(form, /setPriceChangeAcknowledged\\(true\\)/);\n  assert.match(form, /repriceLines\\(changedLines, effectiveAt\\)/);')
e2e=f'{web}/e2e/sales-orders-price-recovery.spec.ts'
replace(e2e,'Giá hệ thống đã thay đổi. Hệ thống đã tính lại; hãy xem từng dòng rồi lưu lại.',notice)
for target, source in [
    (f'{api}/test/manual-sales-order-edit-postgres.test.js', '.agent-price-postgres.txt'),
    (e2e, '.agent-price-browser.txt'),
]:
    p=Path(target); p.write_text(p.read_text().rstrip()+'\n'+Path(source).read_text())
    Path(source).unlink()
Path('.github/workflows/agent-price-assemble.yml').unlink()
Path('.agent-price-assemble.py').unlink()
print('Applied scoped Company price-integrity source and regression changes.')
