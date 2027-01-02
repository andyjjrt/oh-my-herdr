# Filter deliveries

`GET /deliveries` returns every delivery, newest first, in pages. Add three optional query
parameters, which combine with each other and with the existing `limit` and `cursor`:

- `status`: one of the existing delivery statuses;
- `endpoint_id`: deliveries of that endpoint;
- `since`: an ISO-8601 time with a zone; deliveries created at or after it.

An invalid value returns 400 in the API's usual error format. An `endpoint_id` that does not exist
returns an empty page.

Following `next_cursor` with the same filters must return every match exactly once, also when new
deliveries arrive in between. New deliveries need not appear in pages already under way.

Update the API documentation and add tests.
