ALTER TABLE rides
  ADD COLUMN IF NOT EXISTS luggage_count integer CHECK (luggage_count >= 0),
  ADD COLUMN IF NOT EXISTS invoice_delivery text CHECK (invoice_delivery IN ('text', 'email')),
  ADD COLUMN IF NOT EXISTS invoice_email text CHECK (
    CASE WHEN invoice_delivery = 'email'
      THEN invoice_email IS NOT NULL AND length(trim(invoice_email)) > 0
      ELSE invoice_email IS NULL
    END
  );
