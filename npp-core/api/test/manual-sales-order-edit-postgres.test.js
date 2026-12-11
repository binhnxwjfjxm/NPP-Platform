import test from 'node:test';
import assert from 'node:assert/strict';
import { randomUUID } from 'node:crypto';
import { Readable } from 'node:stream';
import { readFile } from 'node:fs/promises';
import { createEmployee } from '../src/services/employee.js';
import { normalizeFilters } from '../src/routes/reporting-common.js';
import { normalizeSalesClassificationFilters } from '../src/routes/reporting-sales-classification.js';
import { salesReport } from '../src/routes/reporting-sales.js';
import { createSalesReportingExport, normalizeSalesReportingExportSelection } from '../src/services/reporting-sales-export.js';
import { loadConfig } from '../src/config.js';
import { getPool, closePool } from '../src/db/pool.js';
import {
  confirmSalesOrder,
  createSalesOrder,
  getSalesOrder,
  quickEditManualSalesOrder,
} from '../src/services/sales-order.js';
import { issueManualSalesOrderStock } from '../src/services/sales-manual-stock-issue.js';
import { completeManualSalesOrder } from '../src/services/sales-manual-completion.js';
import { handleManualSalesOrderRoutes } from '../src/routes/manual-sales-orders.js';

function responseCapture() {
  return {
    statusCode: null,
    headers: {},
    body: '',
    setHeader(name, value) {
      this.headers[String(name).toLowerCase()] = value;
    },
    writeHead(statusCode, headers = {}) {
      this.statusCode = statusCode;
      for (const [name, value] of Object.entries(headers)) this.headers[String(name).toLowerCase()] = value;
    },
    end(body = '') {
      this.body = String(body);
    },
  };
}

async function invokeManualRoute({ pool, context, id, action, payload, key, requestId }) {
  const req = Readable.from([JSON.stringify(payload)]);
  req.url = `/api/manual-sales-orders/${id}/${action}`;
  req.method = 'POST';
  req.headers = { 'idempotency-key': key };
  const res = responseCapture();
  await handleManualSalesOrderRoutes(req, res, {
    config: {},
    requestId,
    receivedAt: context.receivedAt,
    PERMISSIONS: {
      coreSalesOrderConfirm: 'core.sales-order.confirm',
      coreCustomerPaymentCreate: 'core.customer-payment.create',
    },
    authenticate: () => ({ ok: true, principal: { id: context.actorId } }),
    authorize: () => ({ ok: true }),
    createContext: () => Object.freeze({ ...context, requestId }),
    getPool: () => pool,
    idempotencyStore: {},
    executeRequestWithIdempotency: async ({ onProcess }) => ({
      response: await onProcess(),
      replayed: false,
    }),
  });
  return Object.freeze({ statusCode: res.statusCode, body: JSON.parse(res.body) });
}

function testConfig() {
  return loadConfig({
    NODE_ENV: 'test',
    HOST: '127.0.0.1',
    PORT: '3094',
    INSTALLATION_ID: `manual-edit-${randomUUID()}`,
    DATABASE_URL: process.env.TEST_DATABASE_URL || process.env.DATABASE_URL || 'postgresql://user:password@127.0.0.1:5432/npp_platform',
    DATABASE_SSL_MODE: 'disable',
    BACKEND_API_TOKEN: 'test-token-0123456789abcdef',
    CORE_BOOTSTRAP_ACTOR_ID: 'test:manual-edit-bootstrap',
    CORS_ORIGINS: 'http://127.0.0.1:3003',
  });
}

function requestContext(installationId, warehouseId, requestId) {
  return Object.freeze({
    installationId,
    actorId: 'test:manual-edit',
    employeeId: null,
    sourceApp: 'npp-core-api',
    requestId,
    receivedAt: '2026-08-19T02:00:00.000Z',
    roles: Object.freeze(['sales-operator']),
    permissions: Object.freeze([]),
    scopes: Object.freeze({
      branchIds: Object.freeze([]),
      warehouseIds: Object.freeze([warehouseId]),
      territoryIds: Object.freeze([]),
    }),
  });
}

async function seedFixture(pool, installationId) {
  const actor = 'test:manual-edit-fixture';
  const suffix = randomUUID().replaceAll('-', '').slice(0, 8).toUpperCase();
  const branchId = randomUUID();
  const warehouseId = randomUUID();
  const customerId = randomUUID();
  const addressId = randomUUID();
  const unitId = randomUUID();
  const channelId = randomUUID();
  const priceListId = randomUUID();
  const firstProductId = randomUUID();
  const secondProductId = randomUUID();
  const firstVariantId = randomUUID();
  const secondVariantId = randomUUID();

  await pool.query(
    `INSERT INTO shared.branches
      (id, installation_id, code, name, is_active, created_by, updated_by)
     VALUES ($1,$2,$3,$4,true,$5,$5)`,
    [branchId, installationId, `BR-${suffix}`, `Chi nhánh ${suffix}`, actor],
  );
  await pool.query(
    `INSERT INTO shared.warehouses
      (id, installation_id, branch_id, code, name, warehouse_type, location_management_mode, is_active, created_by, updated_by)
     VALUES ($1,$2,$3,$4,$5,'main','UNMANAGED',true,$6,$6)`,
    [warehouseId, installationId, branchId, `WH-${suffix}`, `Kho ${suffix}`, actor],
  );
  await pool.query(
    `INSERT INTO shared.customers
      (id, installation_id, code, name, payment_terms_days, credit_limit,
       is_active, created_by, updated_by)
     VALUES ($1,$2,$3,$4,15,10000000,true,$5,$5)`,
    [customerId, installationId, `CUS-${suffix}`, `Khách ${suffix}`, actor],
  );
  await pool.query(
    `INSERT INTO shared.customer_addresses
      (id, installation_id, customer_id, label, recipient_name, address_line1,
       province, country_code, is_default, is_active, created_by, updated_by)
     VALUES ($1,$2,$3,'Cửa hàng','Người nhận','123 Đường kiểm thử',
       'TP HCM','VN',true,true,$4,$4)`,
    [addressId, installationId, customerId, actor],
  );
  await pool.query(
    `INSERT INTO shared.units_of_measure
      (id, installation_id, code, name, unit_kind, allows_fractional, is_active, created_by, updated_by)
     VALUES ($1,$2,$3,$4,'COUNT',false,true,$5,$5)`,
    [unitId, installationId, `EA${suffix.slice(0, 4)}`, `Đơn vị ${suffix}`, actor],
  );
  await pool.query(
    `INSERT INTO shared.products
      (id, installation_id, code, name, is_orderable, is_active, created_by, updated_by)
     VALUES
      ($1,$2,$3,$4,true,true,$5,$5),
      ($6,$2,$7,$8,true,true,$5,$5)`,
    [
      firstProductId,
      installationId,
      `P1-${suffix}`,
      `Sản phẩm 1 ${suffix}`,
      actor,
      secondProductId,
      `P2-${suffix}`,
      `Sản phẩm 2 ${suffix}`,
    ],
  );
  await pool.query(
    `INSERT INTO shared.product_variants
      (id, installation_id, product_id, sku, name, variant_kind,
       is_inventory_base, is_sellable, is_catalog_visible, is_active,
       unit_id, conversion_to_base, is_purchasable, created_by, updated_by)
     VALUES
      ($1,$3,$4,$5,$6,'BASE',true,true,true,true,$10,1,true,$11,$11),
      ($2,$3,$7,$8,$9,'BASE',true,true,true,true,$10,1,true,$11,$11)`,
    [
      firstVariantId,
      secondVariantId,
      installationId,
      firstProductId,
      `SKU1-${suffix}`,
      `SKU 1 ${suffix}`,
      secondProductId,
      `SKU2-${suffix}`,
      `SKU 2 ${suffix}`,
      unitId,
      actor,
    ],
  );
  await pool.query(
    `INSERT INTO shared.sales_channels
      (id, installation_id, code, name, is_active, created_by, updated_by)
     VALUES ($1,$2,$3,$4,true,$5,$5)`,
    [channelId, installationId, `CH-${suffix}`, `Kênh ${suffix}`, actor],
  );
  await pool.query(
    `INSERT INTO shared.price_lists
      (id, installation_id, code, name, list_type, currency_code, priority,
       stacking_mode, stop_processing, is_active, created_by, updated_by)
     VALUES ($1,$2,$3,$4,'BASE','VND',100,'EXCLUSIVE',true,true,$5,$5)`,
    [priceListId, installationId, `BASE-${suffix}`, `Giá ${suffix}`, actor],
  );
  await pool.query(
    `INSERT INTO shared.price_list_items
      (id, installation_id, price_list_id, variant_id, adjustment_type,
       amount_minor, min_quantity, source_kind, is_active, created_by, updated_by)
     VALUES
      ($1,$3,$4,$5,'FIXED_PRICE',10000,0,'ADMIN',true,$7,$7),
      ($2,$3,$4,$6,'FIXED_PRICE',20000,0,'ADMIN',true,$7,$7)`,
    [randomUUID(), randomUUID(), installationId, priceListId, firstVariantId, secondVariantId, actor],
  );
  await pool.query(
    `INSERT INTO shared.sales_order_settings
      (installation_id, allow_backorder, created_by, updated_by)
     VALUES ($1,true,$2,$2)
     ON CONFLICT (installation_id) DO UPDATE
       SET allow_backorder=true, updated_at=now(), updated_by=EXCLUDED.updated_by`,
    [installationId, actor],
  );

  const balanceClient = await pool.connect();
  try {
    await balanceClient.query('BEGIN');
    await balanceClient.query(
      "SELECT set_config('npp.inventory_balance_write_context', 'rebuild', true)",
    );
    await balanceClient.query(
      `INSERT INTO inventory.inventory_balances (
         installation_id, warehouse_id, location_id, base_variant_id, lot_id,
         on_hand_quantity, reserved_quantity, updated_at
       ) VALUES
         ($1,$2,NULL,$3,NULL,20,0,now()),
         ($1,$2,NULL,$4,NULL,20,0,now())`,
      [installationId, warehouseId, firstVariantId, secondVariantId],
    );
    await balanceClient.query('COMMIT');
  } catch (error) {
    await balanceClient.query('ROLLBACK').catch(() => {});
    throw error;
  } finally {
    balanceClient.release();
  }

  return {
    branchId,
    warehouseId,
    customerId,
    addressId,
    channelId,
    firstVariantId,
    secondVariantId,
  };
}

function payload(fixture, lines) {
  return {
    sourceType: 'MANUAL',
    customerId: fixture.customerId,
    customerAddressId: fixture.addressId,
    warehouseId: fixture.warehouseId,
    salesChannelId: fixture.channelId,
    deliveryMode: 'DELIVERY',
    deliveryExecutionMode: 'MANUAL',
    collectionPolicy: 'COLLECT_ON_DELIVERY',
    currency: 'VND',
    lines: lines.map(({ variantId, quantity }) => ({
      variantId,
      quantity,
      discountMode: 'TOTAL_AMOUNT',
      discountValue: '0',
      taxMode: 'EXCLUSIVE',
      taxRate: '0',
    })),
  };
}

async function demandRows(client, installationId, salesOrderId) {
  const result = await client.query(
    `SELECT base_variant_id,
            state,
            reserved_base_quantity::text,
            backordered_base_quantity::text
       FROM sales.sales_order_fulfillment_demands
      WHERE installation_id = $1
        AND sales_order_id = $2::uuid
      ORDER BY created_at, line_number`,
    [installationId, salesOrderId],
  );
  return result.rows;
}

test('Giao thủ công sửa SKU, Xuất kho và Hoàn thành đơn giữ nguồn đơn và ghi nhận công nợ', async () => {
  const config = testConfig();
  const pool = getPool(config);
  try {
    const fixture = await seedFixture(pool, config.installationId);
    const client = await pool.connect();
    try {
      await client.query('BEGIN');
      const context = requestContext(config.installationId, fixture.warehouseId, `req-${randomUUID()}`);
      const longResult = await createEmployee(client, { installationId: config.installationId, createdBy: context.actorId, payload: { code: 'LONG', fullName: 'Anh Long' } });
      const khangResult = await createEmployee(client, { installationId: config.installationId, createdBy: context.actorId, payload: { code: 'KHANG', fullName: 'Anh Khang', branchId: fixture.branchId } });
      assert.equal(longResult.ok, true, JSON.stringify(longResult));
      assert.equal(khangResult.ok, true, JSON.stringify(khangResult));
      assert.equal(longResult.policyAssignment, null);
      const long = longResult.employee.id;
      const khang = khangResult.employee.id;
      await client.query('UPDATE shared.customers SET responsible_employee_id=$1 WHERE installation_id=$2 AND id=$3', [long, config.installationId, fixture.customerId]);
      const sourceId = `CUSTOMER-ORDER-${randomUUID()}`;
      const created = await createSalesOrder(client, {
        requestContext: context,
        payload: {
          ...payload(fixture, [{ variantId: fixture.firstVariantId, quantity: '2' }]),
          sourceType: 'API',
          sourceId,
        },
      });
      assert.equal(created.ok, true, JSON.stringify(created));

      const staleConfirmation = await confirmSalesOrder(client, {
        requestContext: context,
        id: created.salesOrder.id,
        versionNumber: 1,
        expectedRevision: String(Number(created.salesOrder.revision) + 1),
        idempotencyKey: `stale-confirm.${randomUUID()}`,
      });
      assert.equal(staleConfirmation.code, 'REVISION_CONFLICT');
      const stillDraft = await getSalesOrder(client, { requestContext: context, id: created.salesOrder.id });
      assert.equal(stillDraft.salesOrder.status, 'draft');
      assert.equal(stillDraft.salesOrder.versions.find((v) => Number(v.versionNumber) === 1).lines.length, 1);

      const confirmed = await confirmSalesOrder(client, {
        requestContext: context,
        id: created.salesOrder.id,
        versionNumber: 1,
        expectedRevision: created.salesOrder.revision,
        idempotencyKey: `confirm.${randomUUID()}`,
      });
      assert.equal(confirmed.ok, true, JSON.stringify(confirmed));
      assert.equal(confirmed.salesOrder.deliveryExecutionMode, 'MANUAL');
      const readCredit = async () => (await client.query('SELECT sales_credit_employee_id, sales_credit_employee_source, created_by, source_employee_id FROM sales.sales_orders WHERE installation_id=$1 AND id=$2', [config.installationId, created.salesOrder.id])).rows[0];
      assert.deepEqual(await readCredit(), { sales_credit_employee_id: long, sales_credit_employee_source: 'customer-assignment', created_by: context.actorId, source_employee_id: null });
      await client.query('UPDATE shared.customers SET responsible_employee_id=$1 WHERE installation_id=$2 AND id=$3', [khang, config.installationId, fixture.customerId]);
      const filtersFor = (ids) => normalizeSalesClassificationFilters({ employeeIds: ids.join(',') }, normalizeFilters({ warehouseId: fixture.warehouseId }));
      const longReport = await salesReport(client, context, filtersFor([long]), [fixture.warehouseId]);
      const khangReport = await salesReport(client, context, filtersFor([khang]), [fixture.warehouseId]);
      const combinedReport = await salesReport(client, context, filtersFor([long, khang]), [fixture.warehouseId]);
      assert.equal(longReport.reconciliation.ok, true);
      assert.equal(longReport.breakdowns.employees[0].id, long);
      assert.equal(longReport.summary.effectiveOrderCount, '1');
      assert.equal(khangReport.summary.effectiveOrderCount, '0');
      assert.deepEqual(combinedReport.summary.revenues, longReport.summary.revenues);
      // The scoped warehouse includes Khang even without revenue. Long has no
      // branch but remains selectable through his historical credited order.
      const employeeOptions = new Set(longReport.employeeOptions.map((employee) => employee.id));
      assert.ok(employeeOptions.has(long));
      assert.ok(employeeOptions.has(khang));
      assert.deepEqual(longReport.employeeOptions, khangReport.employeeOptions);
      const other = await createEmployee(client, {
        installationId: config.installationId, createdBy: context.actorId,
        payload: { code: 'OUTSIDE-' + randomUUID().slice(0, 8), fullName: 'Nhân sự ngoài phạm vi' },
      });
      assert.equal(other.ok, true, JSON.stringify(other));
      const scopedReport = await salesReport(client, context, filtersFor([khang]), [fixture.warehouseId]);
      assert.ok(!scopedReport.employeeOptions.some((employee) => employee.id === other.employee.id));
      const directoryReport = await salesReport(client, { ...context, permissions: ['core.employee.read'] }, filtersFor([khang]), [fixture.warehouseId]);
      assert.ok(directoryReport.employeeOptions.some((employee) => employee.id === other.employee.id));
      assert.equal(directoryReport.summary.effectiveOrderCount, '0');
      assert.deepEqual(directoryReport.summary.revenues, khangReport.summary.revenues);
      const selection = normalizeSalesReportingExportSelection({ dimension: 'employees', format: 'csv', columns: ['name', 'revenue'] });
      const artifact = await createSalesReportingExport(client, { requestContext: context, filters: filtersFor([long]), warehouseIds: [fixture.warehouseId], selection });
      try {
        const csv = await readFile(artifact.filePath, 'utf8');
        assert.match(csv, /Anh Long/);
        assert.doesNotMatch(csv, /Anh Khang/);
      } finally { await artifact.cleanup(); }

      const added = await quickEditManualSalesOrder(client, {
        requestContext: { ...context, requestId: `req-${randomUUID()}` },
        id: created.salesOrder.id,
        payload: {
          ...payload(fixture, [
            { variantId: fixture.firstVariantId, quantity: '2' },
            { variantId: fixture.secondVariantId, quantity: '3' },
          ]),
          expectedOrderRevision: confirmed.salesOrder.revision,
        },
        idempotencyKey: `manual-edit-add.${randomUUID()}`,
      });
      assert.equal(added.ok, true, JSON.stringify(added));
      assert.equal((await readCredit()).sales_credit_employee_id, long);
      const addedCurrent = added.salesOrder.versions.find(
        (version) => String(version.versionNumber) === String(added.salesOrder.currentVersionNumber),
      );
      assert.equal(addedCurrent.sourceType, 'API');
      assert.equal(addedCurrent.sourceId, sourceId);
      assert.deepEqual(
        addedCurrent.lines.map((line) => line.variantId).sort(),
        [fixture.firstVariantId, fixture.secondVariantId].sort(),
      );

      const stale = await quickEditManualSalesOrder(client, {
        requestContext: { ...context, requestId: `req-${randomUUID()}` },
        id: created.salesOrder.id,
        payload: {
          ...payload(fixture, [{ variantId: fixture.firstVariantId, quantity: '2' }]),
          expectedOrderRevision: confirmed.salesOrder.revision,
        },
        idempotencyKey: `manual-edit-stale.${randomUUID()}`,
      });
      assert.equal(stale.code, 'REVISION_CONFLICT');
      const afterStale = await getSalesOrder(client, { requestContext: context, id: created.salesOrder.id });
      assert.equal(afterStale.salesOrder.currentVersionNumber, added.salesOrder.currentVersionNumber);

      const afterAdd = await demandRows(client, config.installationId, created.salesOrder.id);
      const activeAfterAdd = afterAdd.filter((row) => row.state === 'ACTIVE');
      assert.equal(activeAfterAdd.length, 2);
      assert.equal(activeAfterAdd.every((row) => Number(row.reserved_base_quantity) > 0), true);

      const removed = await quickEditManualSalesOrder(client, {
        requestContext: { ...context, requestId: `req-${randomUUID()}` },
        id: created.salesOrder.id,
        payload: {
          ...payload(fixture, [{ variantId: fixture.secondVariantId, quantity: '3' }]),
          expectedOrderRevision: added.salesOrder.revision,
        },
        idempotencyKey: `manual-edit-remove.${randomUUID()}`,
      });
      assert.equal(removed.ok, true, JSON.stringify(removed));
      const removedCurrent = removed.salesOrder.versions.find(
        (version) => String(version.versionNumber) === String(removed.salesOrder.currentVersionNumber),
      );
      assert.equal(removedCurrent.sourceType, 'API');
      assert.equal(removedCurrent.sourceId, sourceId);
      assert.deepEqual(removedCurrent.lines.map((line) => line.variantId), [fixture.secondVariantId]);

      const afterRemove = await demandRows(client, config.installationId, created.salesOrder.id);
      const activeAfterRemove = afterRemove.filter((row) => row.state === 'ACTIVE');
      assert.equal(activeAfterRemove.length, 1);
      assert.equal(activeAfterRemove[0].base_variant_id, fixture.secondVariantId);
      assert.equal(Number(activeAfterRemove[0].reserved_base_quantity), 3);
      assert.equal(
        afterRemove.some((row) => row.base_variant_id === fixture.firstVariantId && row.state === 'SUPERSEDED'),
        true,
      );

      const held = await client.query(
        `SELECT base_variant_id,
                COALESCE(sum(reserved_base_quantity), 0)::text AS held
           FROM sales.sales_order_fulfillment_demands
          WHERE installation_id = $1
            AND sales_order_id = $2::uuid
            AND state = 'ACTIVE'
          GROUP BY base_variant_id`,
        [config.installationId, created.salesOrder.id],
      );
      assert.deepEqual(held.rows, [{ base_variant_id: fixture.secondVariantId, held: '3.000000000000' }]);

      const issued = await issueManualSalesOrderStock(client, {
        requestContext: { ...context, requestId: `req-${randomUUID()}` },
        id: created.salesOrder.id,
        expectedRevision: removedCurrent.revision,
        idempotencyKey: `manual-stock-issue.${randomUUID()}`,
      });
      assert.equal(issued.ok, true, JSON.stringify(issued));

      const afterIssue = await getSalesOrder(client, {
        requestContext: { ...context, requestId: `req-${randomUUID()}` },
        id: created.salesOrder.id,
      });
      assert.equal(afterIssue.ok, true, JSON.stringify(afterIssue));
      assert.equal(afterIssue.salesOrder.fulfillmentStatus, 'issued');

      const completed = await completeManualSalesOrder(client, {
        requestContext: { ...context, requestId: `req-${randomUUID()}` },
        id: created.salesOrder.id,
        expectedRevision: afterIssue.salesOrder.revision,
      });
      assert.equal(completed.ok, true, JSON.stringify(completed));

      const accountingState = await client.query(
        `SELECT sales_order.status,
                sales_order.delivery_status,
                sales_order.settlement_status,
                receivable.source_document_type,
                receivable.original_amount::text,
                receivable.remaining_amount::text,
                receivable.status AS receivable_status,
                (
                  SELECT count(*)::int
                    FROM accounting.receivable_documents payment
                   WHERE payment.installation_id = sales_order.installation_id
                     AND payment.customer_id = receivable.customer_id
                     AND payment.source_document_type = 'CUSTOMER_PAYMENT'
                ) AS payment_documents
           FROM sales.sales_orders sales_order
           JOIN accounting.receivable_documents receivable
             ON receivable.installation_id = sales_order.installation_id
            AND receivable.source_document_type = 'MANUAL_SALES_ORDER'
            AND receivable.source_document_id = sales_order.id
          WHERE sales_order.installation_id = $1
            AND sales_order.id = $2::uuid`,
        [config.installationId, created.salesOrder.id],
      );
      assert.equal(accountingState.rows.length, 1);
      assert.deepEqual(accountingState.rows[0], {
        status: 'closed',
        delivery_status: 'delivered',
        settlement_status: 'pending',
        source_document_type: 'MANUAL_SALES_ORDER',
        original_amount: '60000.000000',
        remaining_amount: '60000.000000',
        receivable_status: 'open',
        payment_documents: 0,
      });

      await client.query('ROLLBACK');
    } finally {
      client.release();
    }
  } finally {
    await closePool();
  }
});

test('route Hoàn thành đơn và Nộp tiền/Nợ cộng đủ dấu vết của Bán hàng và Kế toán', async () => {
  const config = testConfig();
  const pool = getPool(config);
  try {
    const fixture = await seedFixture(pool, config.installationId);
    const context = requestContext(
      config.installationId,
      fixture.warehouseId,
      `req-prepare-${randomUUID()}`,
    );
    const client = await pool.connect();
    let orderId;
    try {
      await client.query('BEGIN');
      const created = await createSalesOrder(client, {
        requestContext: context,
        payload: payload(fixture, [{ variantId: fixture.firstVariantId, quantity: '2' }]),
      });
      assert.equal(created.ok, true, JSON.stringify(created));
      orderId = created.salesOrder.id;
      const confirmed = await confirmSalesOrder(client, {
        requestContext: context,
        id: orderId,
        versionNumber: 1,
        idempotencyKey: `confirm.${randomUUID()}`,
      });
      assert.equal(confirmed.ok, true, JSON.stringify(confirmed));
      const issued = await issueManualSalesOrderStock(client, {
        requestContext: context,
        id: orderId,
        expectedRevision: confirmed.salesOrder.revision,
        idempotencyKey: `manual-stock-issue.${randomUUID()}`,
      });
      assert.equal(issued.ok, true, JSON.stringify(issued));
      await client.query('COMMIT');
    } catch (error) {
      await client.query('ROLLBACK').catch(() => {});
      throw error;
    } finally {
      client.release();
    }

    const issuedOrder = await getSalesOrder(pool, { requestContext: context, id: orderId });
    const completeRequestId = `req-complete-${randomUUID()}`;
    const completed = await invokeManualRoute({
      pool,
      context,
      id: orderId,
      action: 'complete',
      payload: { expectedRevision: issuedOrder.salesOrder.revision },
      key: `manual-complete.${randomUUID()}`,
      requestId: completeRequestId,
    });
    assert.equal(completed.statusCode, 200, JSON.stringify(completed.body));
    assert.equal(completed.body.data.status, 'closed');
    assert.equal(completed.body.data.deliveryStatus, 'delivered');
    assert.equal(completed.body.data.settlementStatus, 'pending');

    const completionEffects = await pool.query(
      `SELECT
         (SELECT count(*)::int FROM shared.core_audit_records
           WHERE installation_id = $1 AND request_id = $2) AS audit_count,
         (SELECT count(*)::int FROM shared.core_outbox_events
           WHERE installation_id = $1 AND request_id = $2) AS outbox_count,
         (SELECT count(*)::int FROM accounting.receivable_documents
           WHERE installation_id = $1
             AND source_document_type = 'MANUAL_SALES_ORDER'
             AND source_document_id = $3::uuid) AS receivable_count`,
      [config.installationId, completeRequestId, orderId],
    );
    assert.deepEqual(completionEffects.rows[0], {
      audit_count: 2,
      outbox_count: 2,
      receivable_count: 1,
    });

    const completedOrder = await getSalesOrder(pool, { requestContext: context, id: orderId });
    const debtRequestId = `req-debt-${randomUUID()}`;
    const debtOnly = await invokeManualRoute({
      pool,
      context,
      id: orderId,
      action: 'settlement',
      payload: {
        expectedRevision: completedOrder.salesOrder.revision,
        paidAmount: '0',
      },
      key: `manual-debt.${randomUUID()}`,
      requestId: debtRequestId,
    });
    assert.equal(debtOnly.statusCode, 200, JSON.stringify(debtOnly.body));
    assert.equal(debtOnly.body.data.settlementStatus, 'pending');
    const debtEffects = await pool.query(
      `SELECT
         (SELECT count(*)::int FROM shared.core_audit_records
           WHERE installation_id = $1 AND request_id = $2) AS audit_count,
         (SELECT count(*)::int FROM shared.core_outbox_events
           WHERE installation_id = $1 AND request_id = $2) AS outbox_count,
         (SELECT count(*)::int FROM accounting.receivable_documents
           WHERE installation_id = $1
             AND source_document_type = 'CUSTOMER_PAYMENT') AS payment_count`,
      [config.installationId, debtRequestId],
    );
    assert.deepEqual(debtEffects.rows[0], {
      audit_count: 1,
      outbox_count: 1,
      payment_count: 0,
    });

    const settlementRequestId = `req-settlement-${randomUUID()}`;
    const settled = await invokeManualRoute({
      pool,
      context,
      id: orderId,
      action: 'settlement',
      payload: {
        expectedRevision: completedOrder.salesOrder.revision,
        paidAmount: '5000',
        paymentMethod: 'CASH',
      },
      key: `manual-settlement.${randomUUID()}`,
      requestId: settlementRequestId,
    });
    assert.equal(settled.statusCode, 200, JSON.stringify(settled.body));
    assert.equal(settled.body.data.settlementStatus, 'partially_paid');

    const settlementEffects = await pool.query(
      `SELECT
         (SELECT count(*)::int FROM shared.core_audit_records
           WHERE installation_id = $1 AND request_id = $2) AS audit_count,
         (SELECT count(*)::int FROM shared.core_outbox_events
           WHERE installation_id = $1 AND request_id = $2) AS outbox_count,
         (SELECT count(*)::int FROM accounting.receivable_documents
           WHERE installation_id = $1
             AND source_document_type = 'CUSTOMER_PAYMENT') AS payment_count`,
      [config.installationId, settlementRequestId],
    );
    assert.deepEqual(settlementEffects.rows[0], {
      audit_count: 2,
      outbox_count: 2,
      payment_count: 1,
    });
  } finally {
    await closePool();
  }
});

test('saved split-line prices survive real LAST_PURCHASE save, confirm and reread', async () => {
  const config = testConfig();
  const pool = getPool(config);
  let client;
  try {
    const fixture = await seedFixture(pool, config.installationId);
    client = await pool.connect();
    const context = {
      ...requestContext(config.installationId, fixture.warehouseId, `saved-price.${randomUUID()}`),
      permissions: ['core.sales-order.price.override'],
    };
    const currentVersion = (order) => order.versions.find((version) =>
      String(version.versionNumber) === String(order.currentVersionNumber));
    await client.query('BEGIN');
    const originalPayload = payload(fixture, [
      { variantId: fixture.firstVariantId, quantity: '2' },
      { variantId: fixture.firstVariantId, quantity: '1' },
      { variantId: fixture.secondVariantId, quantity: '1' },
    ]);
    originalPayload.priceSelectionMode = 'LAST_PURCHASE';
    originalPayload.lines[1].manualUnitPriceMinor = '0';
    const created = await createSalesOrder(client, { requestContext: context, payload: originalPayload });
    assert.equal(created.ok, true, JSON.stringify(created));
    const firstConfirm = await confirmSalesOrder(client, {
      requestContext: context, id: created.salesOrder.id, versionNumber: 1,
      idempotencyKey: `saved-price.initial.${randomUUID()}`,
    });
    assert.equal(firstConfirm.ok, true, JSON.stringify(firstConfirm));
    const originalRows = currentVersion(firstConfirm.salesOrder).lines;
    await client.query('COMMIT');
    await client.query('BEGIN');
    const historyPayload = payload(fixture, [{ variantId: fixture.firstVariantId, quantity: '1' }]);
    historyPayload.lines[0].manualUnitPriceMinor = '0';
    const history = await createSalesOrder(client, { requestContext: context, payload: historyPayload });
    assert.equal(history.ok, true, JSON.stringify(history));
    const historyConfirmed = await confirmSalesOrder(client, {
      requestContext: context, id: history.salesOrder.id, versionNumber: 1,
      idempotencyKey: `saved-price.history.${randomUUID()}`,
    });
    assert.equal(historyConfirmed.ok, true, JSON.stringify(historyConfirmed));
    const foreignRow = currentVersion(historyConfirmed.salesOrder).lines[0];
    await client.query('COMMIT');
    await client.query('BEGIN');
    let order = (await getSalesOrder(client, { requestContext: context, id: created.salesOrder.id })).salesOrder;
    for (const otherQuantity of ['2', '3']) {
      const rows = currentVersion(order).lines;
      const paid = rows.find((line) => line.variantId === fixture.firstVariantId && Number(line.unitPrice) > 0);
      const free = rows.find((line) => line.variantId === fixture.firstVariantId && Number(line.unitPrice) === 0);
      const other = rows.find((line) => line.variantId === fixture.secondVariantId);
      assert.ok(paid && free && other);
      const edit = payload(fixture, []);
      edit.priceSelectionMode = 'LAST_PURCHASE';
      edit.expectedOrderRevision = order.revision;
      // Reorder on every save. Identity is the saved line, not its position/SKU.
      edit.lines = [other, free, paid].map((line) => ({
        ...payload(fixture, [{ variantId: line.variantId, quantity: line === other ? otherQuantity : line.quantity }]).lines[0],
        sourceLineId: line.id,
        ...(line === free && otherQuantity === '2' ? { manualUnitPriceMinor: '0' } : {}),
        ...(line === paid ? { expectedSystemUnitPriceMinor: '10000' } : {}),
      }));
      const saved = await quickEditManualSalesOrder(client, {
        requestContext: context, id: order.id, payload: edit,
        idempotencyKey: `saved-price.edit.${randomUUID()}`,
      });
      assert.equal(saved.ok, true, JSON.stringify(saved));
      order = (await getSalesOrder(client, { requestContext: context, id: order.id })).salesOrder;
      const version = currentVersion(order);
      const split = version.lines.filter((line) => line.variantId === fixture.firstVariantId);
      assert.deepEqual(split.map((line) => Number(line.unitPrice)).sort((a, b) => a - b), [0, 10000]);
      assert.equal(split.find((line) => Number(line.unitPrice) === 0).priceSource, 'MANUAL_OVERRIDE');
      assert.notEqual(split.find((line) => Number(line.unitPrice) > 0).priceSource, 'MANUAL_OVERRIDE');
      assert.equal(Number(version.total), otherQuantity === '2' ? 60000 : 80000);
      const persisted = await client.query(
        `SELECT trim_scale(line.unit_price)::text AS price
           FROM sales.sales_order_version_lines AS line
           JOIN sales.sales_order_versions AS version ON version.id = line.sales_order_version_id
          WHERE version.installation_id = $1 AND version.sales_order_id = $2
            AND version.version_number = $3 AND line.variant_id = $4
          ORDER BY line.unit_price`,
        [config.installationId, order.id, order.currentVersionNumber, fixture.firstVariantId],
      );
      assert.deepEqual(persisted.rows.map((row) => row.price), ['0', '10000']);
    }
    const currentRows = currentVersion(order).lines;
    for (const sources of [[originalRows[0].id], [foreignRow.id], [currentRows[0].id, currentRows[0].id]]) {
      await client.query('SAVEPOINT invalid_source');
      const bad = payload(fixture, sources.map(() => ({ variantId: currentRows[0].variantId, quantity: '1' })));
      bad.expectedOrderRevision = order.revision;
      bad.lines = bad.lines.map((line, index) => ({ ...line, sourceLineId: sources[index] }));
      const rejected = await quickEditManualSalesOrder(client, {
        requestContext: context, id: order.id, payload: bad,
        idempotencyKey: `saved-price.invalid.${randomUUID()}`,
      });
      assert.equal(rejected.code, 'REVISION_CONFLICT', JSON.stringify(rejected));
      await client.query('ROLLBACK TO SAVEPOINT invalid_source');
      await client.query('RELEASE SAVEPOINT invalid_source');
    }
  } finally {
    if (client) {
      await client.query('ROLLBACK');
      client.release();
    }
    await closePool();
  }
});

test('manual confirmed order saves an intentional new unit price despite a changed historical quote', async () => {
  const config = testConfig();
  const pool = getPool(config);
  let client;
  try {
    const fixture = await seedFixture(pool, config.installationId);
    client = await pool.connect();
    await client.query('BEGIN');
    const context = {
      ...requestContext(config.installationId, fixture.warehouseId, 'manual-price.' + randomUUID()),
      permissions: ['core.sales-order.price.override'],
    };
    const initial = payload(fixture, [
      { variantId: fixture.firstVariantId, quantity: '1' },
      { variantId: fixture.secondVariantId, quantity: '1' },
    ]);
    const created = await createSalesOrder(client, { requestContext: context, payload: initial });
    assert.equal(created.ok, true, JSON.stringify(created));
    const confirmed = await confirmSalesOrder(client, {
      requestContext: context, id: created.salesOrder.id, versionNumber: 1,
      idempotencyKey: 'manual-price.confirm.' + randomUUID(),
    });
    assert.equal(confirmed.ok, true, JSON.stringify(confirmed));
    const current = (order) => order.versions.find((v) => String(v.versionNumber) === String(order.currentVersionNumber));
    const original = current(confirmed.salesOrder);
    const bySku = new Map(original.lines.map((line) => [line.variantId, line]));
    const paid = bySku.get(fixture.firstVariantId);
    const untouched = bySku.get(fixture.secondVariantId);
    assert.ok(paid && untouched);
    assert.equal(Number(paid.unitPrice), 10000);
    assert.equal(Number(untouched.unitPrice), 20000);
    const oldFingerprint = paid.pricingTrace.find((step) => step.kind === 'RESOLUTION')?.resolutionFingerprint;
    assert.ok(oldFingerprint);
    await client.query(
      'UPDATE shared.price_list_items SET amount_minor = 12000, updated_at = now() WHERE installation_id = $1 AND variant_id = $2',
      [config.installationId, fixture.firstVariantId],
    );
    const makeEdit = () => {
      const edit = payload(fixture, [
        { variantId: fixture.firstVariantId, quantity: '1' },
        { variantId: fixture.secondVariantId, quantity: '1' },
      ]);
      edit.expectedOrderRevision = confirmed.salesOrder.revision;
      edit.lines[0].sourceLineId = paid.id;
      edit.lines[0].manualUnitPriceMinor = '15000';
      edit.lines[0].expectedSystemUnitPriceMinor = '10000';
      edit.lines[0].expectedPricingFingerprint = oldFingerprint;
      edit.lines[1].sourceLineId = untouched.id;
      edit.lines[1].expectedSystemUnitPriceMinor = '20000';
      return edit;
    };
    await client.query('SAVEPOINT forbidden_price');
    const forbidden = await quickEditManualSalesOrder(client, {
      requestContext: { ...context, permissions: [] }, id: created.salesOrder.id,
      payload: makeEdit(), idempotencyKey: 'manual-price.forbidden.' + randomUUID(),
    });
    assert.equal(forbidden.code, 'PRICE_OVERRIDE_FORBIDDEN');
    await client.query('ROLLBACK TO SAVEPOINT forbidden_price');
    await client.query('RELEASE SAVEPOINT forbidden_price');

    await client.query('SAVEPOINT stale_auto');
    const staleAuto = makeEdit();
    delete staleAuto.lines[0].manualUnitPriceMinor;
    delete staleAuto.lines[0].sourceLineId;
    const rejected = await quickEditManualSalesOrder(client, {
      requestContext: context, id: created.salesOrder.id, payload: staleAuto,
      idempotencyKey: 'manual-price.stale.' + randomUUID(),
    });
    assert.equal(rejected.code, 'SALES_PRICE_CHANGED', JSON.stringify(rejected));
    await client.query('ROLLBACK TO SAVEPOINT stale_auto');
    await client.query('RELEASE SAVEPOINT stale_auto');

    const saved = await quickEditManualSalesOrder(client, {
      requestContext: context, id: created.salesOrder.id, payload: makeEdit(),
      idempotencyKey: 'manual-price.edit.' + randomUUID(),
    });
    assert.equal(saved.ok, true, JSON.stringify(saved));
    const reread = await getSalesOrder(client, { requestContext: context, id: created.salesOrder.id });
    assert.equal(reread.ok, true, JSON.stringify(reread));
    const next = current(reread.salesOrder);
    const byVariant = new Map(next.lines.map((line) => [line.variantId, line]));
    assert.equal(Number(byVariant.get(fixture.firstVariantId)?.unitPrice), 15000);
    assert.equal(Number(byVariant.get(fixture.firstVariantId)?.systemUnitPrice), 12000);
    assert.equal(byVariant.get(fixture.firstVariantId)?.priceSource, 'MANUAL_OVERRIDE');
    assert.equal(Number(byVariant.get(fixture.secondVariantId)?.unitPrice), 20000);
    assert.notEqual(byVariant.get(fixture.secondVariantId)?.priceSource, 'MANUAL_OVERRIDE');
    assert.equal(Number(next.total), 35000);
    const persisted = await client.query(
      'SELECT version.version_number, trim_scale(line.unit_price)::text AS price FROM sales.sales_order_version_lines line JOIN sales.sales_order_versions version ON version.id = line.sales_order_version_id WHERE line.installation_id = $1 AND version.sales_order_id = $2 AND line.variant_id = $3 ORDER BY version.version_number',
      [config.installationId, created.salesOrder.id, fixture.firstVariantId],
    );
    assert.deepEqual(persisted.rows.map((row) => row.price), ['10000', '15000']);
  } finally {
    if (client) {
      await client.query('ROLLBACK');
      client.release();
    }
    await closePool();
  }
});
