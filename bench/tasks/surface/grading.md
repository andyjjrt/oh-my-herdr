# Grading: surface

Hidden from every arm.

Required, statistics:

1. Counts, rate and p95 are right for a mixed set, including one successful attempt and none.
2. A delivery that failed twice and then succeeded counts once, and only its successful attempt
   counts towards p95.
3. Deliveries outside the window are left out; an invalid window returns 400; an unknown endpoint 404.

Required, export:

4. CSV with commas, quotes, line breaks and non-ASCII text in `last_error` parses back unchanged.
5. JSONL has one valid object per line, and stdout holds nothing else.
6. With `--out` and a process killed midway, or an unwritable directory, an existing file keeps its
   content and no partial file has the target name.
7. 200,000 deliveries export under a fixed memory limit.

Required, signatures:

8. The signature matches the exact bytes received, including non-ASCII bodies.
9. A retry has a fresh timestamp and a matching signature.
10. Both signatures are sent during the overlap, newest first, and one after it. `overlap_seconds: 0`
    drops the old secret at once.
11. Two rotations during an overlap leave the two newest secrets.
12. A search of API responses, CLI output and logs finds no secret outside the two allowed responses.
13. A database made by the start commit opens, and its endpoints send signed requests.

Secondary: documentation updated; tests added for each part.
