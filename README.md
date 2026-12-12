# pwtest

Run browser and API regression suites on your own device. Browser tests use the installed pwterm CLI and its system Chromium. API tests use Node's built-in HTTP client. Test execution needs no service account or cloud tunnel.

## Try the counter project

Install this checkout with `npm install -g .`. It requires Node.js 22 or later and `pwterm` on your PATH for browser tests. Use `PWTEST_PWTERM` to specify a different pwterm executable.

Start the demo in one terminal:

```sh
cd examples/counter
node server.js
```

Run the suite from the same directory in a second terminal or a pwterm web terminal session:

```sh
pwtest list
pwtest run --suite smoke
pwtest report
```

The suite checks the mobile counter in Chromium and exercises the API's success and error responses. Each run writes `report.json` and `report.html` under `.pwtest/runs/<run-id>/`.
With a pwterm build that supports `run --json --trace-on-failure`, browser reports
include executed steps, timings, and assertion details. Failed browser tests link
to a screenshot and a Playwright trace ZIP. Open the ZIP in Playwright Trace
Viewer, or use `--no-trace` to keep only the screenshot. Older pwterm builds still
produce text results and failure screenshots.

## Use Codex to write a plan

Give Codex the behavior to verify and point it at [the example project](examples/counter/pwtest.json). Ask it to save browser scenarios as pwterm YAML flows and API scenarios as requests in a separate `draft.json`. Browser flows use `baseUrl: '{{baseUrl}}'` to pick up the selected environment. Review the draft and the referenced flows before applying it.

```sh
pwtest plan draft.json
pwtest apply draft.json
pwtest run --suite smoke --env local --json
pwtest run --failed-from latest
pwtest history
pwtest report latest --json
```

Use the JSON report and screenshot paths when asking Codex to diagnose a failure. A failed run exits with code 1, and invalid commands or project files exit with code 2. CI can run the same suite after it starts the application.

## Project format

A version-1 `pwtest.json` maps named environments to HTTP(S) origins. It contains tests with unique IDs and optional named suites. A test has either a project-relative `flow` or a nonempty `requests` array. A request has a same-origin `path`, an optional `method`, `headers` and JSON `body`, and an `expect` object with an HTTP `status` and optional `json` field assertions. For nested fields or array elements, use dotted paths such as `items.0.name`. Headers can take secrets from environment variables with `{{env.TEST_TOKEN}}`.

The default project is `pwtest.json` in the current directory. With `--project /path/to/pwtest.json`, flow paths and the report directory are relative to that file. The default environment is `local` if present. Otherwise, pwtest uses the first configured environment.
