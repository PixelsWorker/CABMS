-- PROPOSAL ONLY. Assign after accounting migrations 0028 and 0029.
-- confirm the final migration number and trusted-manifest transition before use.
-- Preserve historical 0022 and its existing sent-item protections.
CREATE TRIGGER quotation_items_no_move_into_sent
BEFORE UPDATE OF quote_id ON quotation_line_items
WHEN NEW.quote_id IS NOT OLD.quote_id
 AND EXISTS (SELECT 1 FROM quotations WHERE id = NEW.quote_id AND acceptance_status != 'DRAFT')
BEGIN
  SELECT RAISE(ABORT, 'Quotation line items are immutable after sending');
END;
