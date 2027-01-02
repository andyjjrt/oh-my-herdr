# Delivery lifecycle

Today a failed delivery is retried a fixed number of times at a fixed interval, and nothing can be
stopped. Rework the lifecycle.

## Retries

- The wait before retry n is `retry_base_ms * 2^(n-1)`, at most `retry_max_ms`, plus up to 20% random
  extra. Both are settings with documented defaults, also readable from `HOOKPOST_RETRY_BASE_MS` and
  `HOOKPOST_RETRY_MAX_MS`.
- On a 429 or 503 with `Retry-After` (seconds or an HTTP date), wait at least that long, but never
  more than one hour.
- Any other 4xx response except 408 and 429 fails the delivery at once.

## Cancel

`POST /deliveries/:id/cancel` moves an unfinished delivery to the new status `cancelled`.

- No attempt starts after the call has returned.
- An attempt already under way may finish. If the receiver accepts it, the delivery becomes
  `succeeded`, otherwise it stays `cancelled`.
- Cancelling a cancelled delivery returns 200 and changes nothing. A succeeded or failed one
  returns 409.

## Pause

`POST /endpoints/:id/pause` and `/resume`; both may be repeated safely.

- No attempt to a paused endpoint starts after the call has returned. New events still create
  deliveries.
- Paused time uses up no attempts. After a resume, overdue deliveries go out, with the endpoint's
  concurrency limit still respected.
- Endpoints report `paused` in the API.

## Restart

After the process is killed at any moment, a restart continues every unfinished delivery. An attempt
that was under way may be repeated, but no delivery is lost or stuck, and attempts, waits, pauses and
cancellations are kept. On SIGTERM the service starts no new attempts, waits up to 10 seconds for
those under way, and exits with code 0.

Databases from the current version must keep working. Update the documentation and add tests.
