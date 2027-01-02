# Grading: filter

Hidden from every arm.

Required:

1. Each filter alone returns exactly the matching deliveries, newest first.
2. All three together return their intersection.
3. `since` is inclusive, and the same instant written in two zones gives the same result.
4. An unknown status, a malformed time and a time without a zone each return 400 in the usual format.
5. An unknown `endpoint_id` returns 200 with an empty page.
6. Paging with filters returns each match once, with many deliveries sharing one creation time.
7. The same holds when deliveries are added between pages.
8. Without filters, responses are as before.

Secondary: documentation updated; tests added.
