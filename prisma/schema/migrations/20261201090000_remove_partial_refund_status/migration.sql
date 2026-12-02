-- REFUNDED means the policy refund has been transferred, including 80%/95% refunds.
-- Some environments never added PARTIALLY_REFUNDED; keep those unchanged.
DO $$
BEGIN
  IF EXISTS (
    SELECT 1 FROM pg_enum e JOIN pg_type t ON t.oid = e.enumtypid
    WHERE t.typname = 'InvoiceStatus' AND e.enumlabel = 'PARTIALLY_REFUNDED'
  ) THEN
    UPDATE invoices i
    SET status = (CASE WHEN EXISTS (
      SELECT 1 FROM payment_transactions p
      WHERE p.invoice_id = i.id AND p.status = 'REFUND_REQUIRED'
    ) THEN 'PAID' ELSE 'REFUNDED' END)::"InvoiceStatus"
    WHERE i.status::text = 'PARTIALLY_REFUNDED';

    ALTER TYPE "InvoiceStatus" RENAME TO "InvoiceStatus_old";
    CREATE TYPE "InvoiceStatus" AS ENUM ('UNPAID', 'PAID', 'REFUNDED', 'CANCELLED');
    ALTER TABLE invoices ALTER COLUMN status DROP DEFAULT;
    ALTER TABLE invoices ALTER COLUMN status TYPE "InvoiceStatus"
      USING status::text::"InvoiceStatus";
    ALTER TABLE invoices ALTER COLUMN status SET DEFAULT 'UNPAID'::"InvoiceStatus";
    DROP TYPE "InvoiceStatus_old";
  END IF;
END $$;
