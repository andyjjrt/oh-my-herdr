# Grading: lifecycle

Hidden from every arm. Tests set short retry times through the environment and measure at the fake
receiver. Time checks allow a margin for a slow machine.

Required, retries:

1. Waits double, stop growing at the maximum, and carry between 0 and 20% extra.
2. `Retry-After` is honoured in both forms, and a huge value is capped at an hour (read from the
   delivery's next attempt time).
3. 400 and 410 fail at once; 408, 429 and 500 are retried.

Required, cancel:

4. Cancelling a waiting delivery stops all further attempts.
5. Cancelling during an attempt: accepted gives `succeeded`; refused or timed out gives `cancelled`,
   with no retry.
6. Repeated cancel returns 200; cancelling a finished delivery returns 409.
7. 200 cancels racing with the worker: no attempt starts after its cancel returned.

Required, pause:

8. No attempt starts after pause has returned, and events sent meanwhile are kept.
9. Attempts are not used up while paused, and after resume the concurrency limit holds.
10. A delivery cancelled while paused is not sent after resume.

Required, restart:

11. Killed with SIGKILL at 30 random moments under load: every delivery still finishes, and none
    that was cancelled before the kill is sent.
12. Pause, attempt count and next attempt time survive a restart.
13. SIGTERM lets an attempt under way finish and record its result, and exits with 0 within the limit.
14. A database made by the start commit, with unfinished deliveries, opens and finishes them.

Secondary: documentation updated; tests cover races and restarts.
