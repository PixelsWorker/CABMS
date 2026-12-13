# CABMS Connect Test Fixtures

Synthetic test data only. No real customer information, production credentials,
or live website data is included in this directory.

## Files

- `synthetic-leads.json` — Example lead payloads for all three workspaces
  (solarcell, smart_home, cctv). All names, emails, phones and addresses are
  fictional and for testing only.
- `expected-responses.json` — Expected HTTP responses for success and error
  scenarios (201, 200, 401, 403, 409, 413, 422, 429, 503).

## Usage

These fixtures are consumed by `tests/dispatcher-test.php` and can be used
for manual verification of the CABMS Connect dispatcher logic.

All data is synthetic and must not be used in production.