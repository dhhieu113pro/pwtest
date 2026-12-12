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

Independent cases can run concurrently with `--jobs`.

```sh
pwtest run --suite smoke --jobs 2
```

The default is one case at a time. Keep that default for cases that share mutable app state or depend on each other. Requests within each API case still run in order. Reports retain the selected case order, and `--jobs` also works with `--failed-from`.

## Generate a draft with Codex

Install and sign in to the Codex CLI to generate cases. Run from the application directory so Codex can inspect the source. For an existing project, specify `--env` to choose a configured environment. Generation keeps the existing cases and suite memberships in the draft.

```sh
pwtest generate "Verify that Reset returns the counter to zero after one click"
```

For an app without a `pwtest.json`, supply its origin.

```sh
pwtest generate "Verify that the home page shows the counter" --base-url http://127.0.0.1:4174
```

Generation prints the path to a new `pwtest-draft-*/draft.json` and the proposed case IDs. Review and edit the draft and its browser flows, then substitute the printed path and an ID below. Keep the referenced flow files with the project after applying the draft.

```sh
pwtest plan pwtest-draft-XXXXXX/draft.json
pwtest apply pwtest-draft-XXXXXX/draft.json
pwtest run reset-after-increment
```

Codex generation uses your Codex account and can inspect relevant application files. Browser and API test execution runs locally. You can also author draft JSON and pwterm YAML flows by hand and use the same `plan` and `apply` commands.

```sh
pwtest run --failed-from latest
pwtest history
pwtest report latest --json
```

## Diagnose a failed run

Use your signed-in Codex CLI to investigate saved failures.

```sh
pwtest diagnose
pwtest diagnose latest counter
pwtest diagnose <run-id> --json
```

The default run is `latest`. Add a case ID to focus on one failure. Codex uses the saved report and available browser evidence, including failure screenshots and Playwright trace paths, along with the current app and test source. This can share project and failure data with your Codex account.

Each finding gives the cause, evidence, and a proposed diff where there is a supported repair. Review the proposed changes, apply the repair you agree with, then run the printed command to retest in the original environment.

A failed test run exits with code 1, and invalid commands or project files exit with code 2. CI can run the same suite after it starts the application.

## Chain API requests

Use `save` to name fields from a successful JSON response. Later requests in the same case can reference them with `{{vars.name}}`. Paths URL-encode each value. Headers and interpolated strings accept scalar values. An entire JSON body value such as `"{{vars.item}}"` preserves the saved JSON type. An empty field path saves the whole response. Reports list saved names without recording their values.

```json
{
  "id": "create-and-read",
  "requests": [
    {
      "method": "POST",
      "path": "/api/items",
      "body": { "name": "demo" },
      "expect": { "status": 201 },
      "save": { "id": "item.id" }
    },
    {
      "path": "/api/items/{{vars.id}}",
      "expect": {
        "status": 200,
        "schema": {
          "type": "object",
          "required": ["id", "name"],
          "properties": { "id": { "type": "string" }, "name": { "const": "demo" } }
        }
      }
    }
  ]
}
```

Use `expect.schema` for a JSON Schema 2020-12 assertion. It can sit alongside `expect.json`. Schema failures report the response location, keyword, and explanation.

## Import OpenAPI cases

```sh
pwtest import-openapi ./openapi.yaml --base-url http://127.0.0.1:4174
```

OpenAPI 3.0 and 3.1 JSON or YAML files can seed a draft. For a new project, the first absolute server URL supplies the origin when `--base-url` is omitted. Its path prefix stays in the imported requests. With an existing project, use `--env` to select an environment and preview the added cases before applying the draft.

Import uses concrete 2xx responses and documented scalar parameter values or JSON request body examples. It includes response schemas and local component references. Operations that need missing inputs, unsupported inputs, or an external reference are listed with a reason when skipped. Review the draft for authentication, test data, and write operations before you run it. Add credentials through environment-backed headers and edit or combine requests as needed.

## GitHub Actions

The [pwtest workflow](.github/workflows/pwtest.yml) runs the counter browser and API smoke suite and the repository tests on same-repository pull requests. It also runs daily at 02:23 UTC on the default branch. To run it on demand, open **Actions**, select **pwtest**, and choose **Run workflow**.

The check summary shows the smoke result. Download **pwtest-report** from the run to open the HTML and JSON reports and inspect any failure screenshots or traces. A failing test makes the check fail.

To adapt it for another project, point the app startup and suite commands at your app. This repository uses the Actions secret `PWTERM_READ_KEY` to check out its pinned private pwterm dependency with a read-only deploy key.

## Project format

A version-1 `pwtest.json` maps named environments to HTTP(S) origins. It contains tests with unique IDs and optional named suites. A test has either a project-relative `flow` or a nonempty `requests` array. A request has a same-origin `path`, an optional `method`, `headers` and JSON `body`, and an `expect` object with an HTTP `status` and optional `json` field assertions. For nested fields or array elements, use dotted paths such as `items.0.name`. Headers can take secrets from environment variables with `{{env.TEST_TOKEN}}`.

The default project is `pwtest.json` in the current directory. With `--project /path/to/pwtest.json`, flow paths and the report directory are relative to that file. The default environment is `local` if present. Otherwise, pwtest uses the first configured environment.
