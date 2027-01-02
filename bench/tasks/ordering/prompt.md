# Events arrive in the wrong order

Support forwarded this:

> Two customers say their systems end up in the wrong state. One sees "order updated" before "order
> created" now and then, mostly after their server has had trouble. The other says it is fine on most
> endpoints but broken on one, and that it started after they changed something in the settings. They
> both say we promise the right order. Our own dashboard shows everything as delivered.

Find out what hookpost promises, find every cause of this in the project, and fix them. Keep what
the project promises elsewhere, including throughput for endpoints that do not need order.

Explain the causes in `docs/incidents/ordering.md`, correct any documentation that is wrong, and add
tests.
