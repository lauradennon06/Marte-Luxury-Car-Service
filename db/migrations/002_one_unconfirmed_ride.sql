CREATE UNIQUE INDEX IF NOT EXISTS rides_one_unconfirmed_per_phone
ON rides (regexp_replace(regexp_replace(phone_number, '[^0-9]', '', 'g'), '^1([0-9]{10})$', '\1'))
WHERE status IN ('pending', 'price_pending', 'customer_confirmed');
