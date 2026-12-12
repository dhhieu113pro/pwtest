# Parallel suite execution

`pwtest run --jobs N` runs up to N independent cases concurrently. Requests within an API case and steps within a browser case remain ordered. The default is one worker.

Each browser case keeps its own artifact directory. Running reports include completed cases, with counts that match the results. Saved reports keep the input case order even when cases finish out of order.
