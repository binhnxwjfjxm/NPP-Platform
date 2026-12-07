-- Attribution is a commercial fact, never an authorization principal.
-- Existing orders retain NULL source and the established legacy report fallback.
ALTER TABLE sales.sales_orders
  ADD COLUMN IF NOT EXISTS sales_credit_employee_id uuid NULL,
  ADD COLUMN IF NOT EXISTS sales_credit_employee_source text NULL;

DO $$
BEGIN
  IF NOT EXISTS (SELECT 1 FROM pg_constraint WHERE conrelid = 'sales.sales_orders'::regclass
                   AND conname = 'sales_orders_credit_employee_fk') THEN
    ALTER TABLE sales.sales_orders ADD CONSTRAINT sales_orders_credit_employee_fk
      FOREIGN KEY (installation_id, sales_credit_employee_id)
      REFERENCES shared.employees (installation_id, id) ON UPDATE RESTRICT ON DELETE RESTRICT;
  END IF;
  IF NOT EXISTS (SELECT 1 FROM pg_constraint WHERE conrelid = 'sales.sales_orders'::regclass
                   AND conname = 'sales_orders_credit_employee_shape') THEN
    ALTER TABLE sales.sales_orders ADD CONSTRAINT sales_orders_credit_employee_shape CHECK (
      (sales_credit_employee_source IS NULL AND sales_credit_employee_id IS NULL)
      OR (sales_credit_employee_source IS NOT NULL AND (
        (sales_credit_employee_source = 'unavailable' AND sales_credit_employee_id IS NULL)
        OR (sales_credit_employee_source IN ('order-source','customer-assignment','creator-user')
            AND sales_credit_employee_id IS NOT NULL)
      ))
    );
  END IF;
END
$$;

-- The canonical confirmation updates the order header from its confirmed version.
-- Capture here, in the same transaction, including callers on an older API release.
-- A nullable source distinguishes legacy records from a captured "unavailable".
CREATE OR REPLACE FUNCTION sales.capture_sales_order_employee_credit()
RETURNS trigger LANGUAGE plpgsql AS $$
BEGIN
  IF OLD.confirmed_at IS NULL AND NEW.confirmed_at IS NOT NULL THEN
    NEW.sales_credit_employee_id := NULL;
    NEW.sales_credit_employee_source := NULL;
    IF NEW.source_employee_id IS NOT NULL THEN
      NEW.sales_credit_employee_id := NEW.source_employee_id;
      NEW.sales_credit_employee_source := 'order-source';
    ELSIF NEW.source_type <> 'MCP' AND NEW.customer_mode = 'EXISTING' THEN
      SELECT c.responsible_employee_id INTO NEW.sales_credit_employee_id
      FROM shared.customers c
      WHERE c.installation_id = NEW.installation_id AND c.id = NEW.customer_id;
      IF NEW.sales_credit_employee_id IS NOT NULL THEN
        NEW.sales_credit_employee_source := 'customer-assignment';
      END IF;
    END IF;
    IF NEW.sales_credit_employee_id IS NULL THEN
      SELECT u.employee_id INTO NEW.sales_credit_employee_id
      FROM shared.users u
      WHERE u.installation_id = NEW.installation_id
        AND NEW.created_by = ('user:' || u.id::text);
      NEW.sales_credit_employee_source := CASE WHEN NEW.sales_credit_employee_id IS NULL
        THEN 'unavailable' ELSE 'creator-user' END;
    END IF;
  ELSIF NEW.sales_credit_employee_id IS DISTINCT FROM OLD.sales_credit_employee_id
     OR NEW.sales_credit_employee_source IS DISTINCT FROM OLD.sales_credit_employee_source THEN
    RAISE EXCEPTION 'Sales order employee credit is immutable outside first confirmation'
      USING ERRCODE = '23514';
  END IF;
  RETURN NEW;
END;
$$;

DROP TRIGGER IF EXISTS sales_orders_capture_employee_credit ON sales.sales_orders;
CREATE TRIGGER sales_orders_capture_employee_credit
BEFORE UPDATE OF confirmed_at, sales_credit_employee_id, sales_credit_employee_source
ON sales.sales_orders
FOR EACH ROW EXECUTE FUNCTION sales.capture_sales_order_employee_credit();
