# Statistics, export and signatures

Three additions to hookpost.

## 1. Endpoint statistics

`GET /endpoints/:id/stats?window=<minutes>` (1 to 10080, default 60) returns, for deliveries created
in that window:

```json
{ "total": 12, "succeeded": 9, "failed": 2, "pending": 1, "success_rate": 0.8182, "p95_ms": 340 }
```

- `pending` counts every delivery that is not finished.
- `success_rate` is succeeded / (succeeded + failed), rounded to 4 decimals, or `null` when nothing
  has finished.
- `p95_ms` is the 95th percentile (nearest rank) of the duration of the successful attempts, or
  `null` when there are none.
- An unknown endpoint returns 404.

## 2. Export

`hookpost export --format csv|jsonl [--endpoint <id>] [--out <file>]` writes all deliveries, oldest
first, with the fields `id, endpoint_id, event_type, status, attempts, created_at, last_error`.

- Output goes to stdout unless `--out` is given. Messages go to stderr only.
- CSV follows RFC 4180 and has a header row.
- With `--out`, a failed export leaves no partial file and does not damage an existing one.
- It must handle 200,000 deliveries without loading them all into memory.

## 3. Signatures

Every request to a receiver carries `X-Hookpost-Timestamp` (Unix seconds, when the attempt is sent)
and `X-Hookpost-Signature`: `v1=<hex>`, the HMAC-SHA256 of `<timestamp>.<raw body>` with the
endpoint's secret.

- `POST /endpoints/:id/rotate-secret` with `{ "overlap_seconds": n }` (0 to 604800) returns
  `{ "secret": "..." }`. Until the overlap ends, requests carry both signatures, newest first,
  separated by a comma.
- Rotating again during an overlap keeps only the two newest secrets.
- Apart from that response and the response that creates an endpoint, no API response, CLI output or
  log contains a secret.
- Endpoints that existed before this change get a secret on upgrade.

Update the documentation and add tests.
