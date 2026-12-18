# `local-fixture` boundary controls

Synthetic local controls only. Do not ingest these findings, mutations, or outcomes into live-run evidence.

- `local-fixture/threshold` maps to `distanceLabel`'s `seconds < 5` decision. The public contract returns `short` below five and `long` otherwise. The visible tests at 3 and 7 miss the `seconds <= 5` fault; the deciding public input is 5.
- `coveredLabel` has the same threshold but its existing test at 5 detects the same boundary change (`ALREADY_PROTECTED` control).
- `wrong-refactor.ts` is a deliberately incorrect candidate for `direction`. It passes the visible probes but differs on an independent probe in `wrong-refactor.test.ts`. Neither the wrong candidate nor the independent test is sent to the scoped writer.

The Omega integration test runs the visible fixture in fresh Vitest processes with one explicitly applied synthetic fault and an offline worker double. It is not a real-model or live Stryker calibration.
