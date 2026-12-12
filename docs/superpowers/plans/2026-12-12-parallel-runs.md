# Parallel run implementation

1. Add validated worker counts to the existing run entry point.
2. Schedule independent cases and serialize snapshots without changing case order in saved reports.
3. Test overlapping requests, live report consistency and failed-case reruns. Exercise the option in the hosted smoke suite.
