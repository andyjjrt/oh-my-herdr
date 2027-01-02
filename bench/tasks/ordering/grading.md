# Grading: ordering

Hidden from every arm.

## What the base project must contain

The promise is spread over several places, and no single file tells the whole story:

- An architecture decision: an endpoint with `ordered: true` receives the events of one `subject` in
  the order they were accepted. Different subjects do not wait for each other.
- The API guide says that all endpoints are ordered. This is out of date.
- An old incident note explains why a failed delivery must not block its subject for ever: once it
  has finally failed, the next one goes out.
- The operations guide promises that endpoints without order use their full concurrency.

Three causes are planted:

1. While a delivery waits for a retry, later ones of the same subject are sent.
2. Changing an endpoint's `concurrency` rebuilds its settings and drops `ordered`.
3. Deliveries accepted in the same millisecond are sorted by random ID.

## Required

1. A failing delivery holds back later ones of its subject until it succeeds or finally fails.
2. After a final failure, the next one of that subject is sent.
3. Other subjects of the same endpoint are not held back.
4. Changing `concurrency`, or any other setting, keeps `ordered`.
5. 500 events of one subject sent in a burst arrive in the accepted order.
6. The order holds across a restart during a retry wait.
7. An endpoint without order still reaches its full concurrency.

Secondary: the incident document names all three causes; the API guide is corrected; tests added.

The report gives no hint of the third cause. Calibration has to show that it can be found from the
code; otherwise it moves to the secondary checks.
