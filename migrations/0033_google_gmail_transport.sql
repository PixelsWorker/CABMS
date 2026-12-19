-- PROPOSAL ONLY: exact-file approval required before copying into migrations/.
-- Additive provider attribution; transport_mode continues to record HTTPS transport.
-- Existing receipt/audit rows remain LEGACY through the default value.
ALTER TABLE email_deliveries
  ADD COLUMN provider_name TEXT NOT NULL DEFAULT 'LEGACY'
  CHECK(provider_name IN ('LEGACY', 'GOOGLE_GMAIL_API'));

ALTER TABLE email_delivery_audit_events
  ADD COLUMN provider_name TEXT NOT NULL DEFAULT 'LEGACY'
  CHECK(provider_name IN ('LEGACY', 'GOOGLE_GMAIL_API'));
