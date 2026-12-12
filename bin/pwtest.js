#!/usr/bin/env node
'use strict';

const { parseArgs, isDeepStrictEqual } = require('node:util');
const path = require('node:path');
const fs = require('node:fs/promises');
const { randomUUID } = require('node:crypto');
const { PROJECT, check, loadProject, readJson, writeJson } = require('../src/project');
const { generate } = require('../src/generate');
const { diagnose } = require('../src/diagnose');
const { importOpenApi } = require('../src/openapi');
const { browserTest, apiTest } = require('../src/runner');
const { reportRoot, history, getReport, saveReport } = require('../src/report');

const help = `pwtest · local browser and API testing

  pwtest generate "<requirement>"    Ask Codex to draft new cases
  pwtest import-openapi <spec>       Draft API tests from a local OpenAPI file
  pwtest plan <draft.json>           Preview added, changed and removed cases
  pwtest apply <draft.json>          Save the reviewed plan as pwtest.json
  pwtest list                        Show environments, suites and cases
  pwtest run [case-id ...]           Run the selected cases, or all cases
  pwtest run --suite <name>          Run a saved suite
  pwtest run --failed-from <run-id>  Rerun failed cases from a saved run
  pwtest diagnose [run-id] [case-id]  Propose fixes for saved failures
  pwtest history                     List saved runs
  pwtest report [run-id]             Show a saved result (default: latest)

Options:
  --env <name>         Select the test environment
  --base-url <origin>  Set the origin for a new project draft
  --project <file>     Project file (default: pwtest.json)
  --jobs <count>       Run up to this many cases at a time (default: 1)
  --no-trace           Run browser tests without recording Playwright traces
  --json               Write JSON to stdout
  --version            Show the installed version
`;

const options = {
  project: { type: 'string', default: PROJECT },
  env: { type: 'string' },
  'base-url': { type: 'string' },
  suite: { type: 'string' },
  jobs: { type: 'string' },
  'failed-from': { type: 'string' },
  json: { type: 'boolean' },
  'no-trace': { type: 'boolean' },
  help: { type: 'boolean', short: 'h' },
  version: { type: 'boolean' },
};

function testList(config) {
  return config.tests.map(({ id, title, flow }) => ({ id, title, kind: flow ? 'browser' : 'api' }));
}

async function preview(file, root, draft) {
  const proposed = await loadProject(draft, root);
  const current = await readJson(file).catch((error) => {
    if (error.code === 'ENOENT' && error.path === file) return null;
    throw error;
  });
  const previousCases = new Map(current?.tests.map((entry) => [entry.id, entry]));
  const updatedCases = new Map(proposed.tests.map((entry) => [entry.id, entry]));
  return {
    proposed,
    changes: {
      added: [...updatedCases.keys()].filter((id) => !previousCases.has(id)),
      updated: [...updatedCases].filter(([id, test]) => previousCases.has(id)
        && !isDeepStrictEqual(previousCases.get(id), test)).map(([id]) => id),
      removed: [...previousCases.keys()].filter((id) => !updatedCases.has(id)),
      environmentsChanged: !isDeepStrictEqual(current?.environments, proposed.environments),
      suitesChanged: !isDeepStrictEqual(current?.suites, proposed.suites),
    },
  };
}

async function execute(config, root, opts, ids) {
  const jobs = Number(opts.jobs ?? 1);
  check(/^\d+$/.test(opts.jobs ?? '1') && Number.isSafeInteger(jobs) && jobs > 0,
    '--jobs must be a positive integer');
  const previous = opts['failed-from'] ? await getReport(root, opts['failed-from']) : null;
  const modes = [ids.length > 0, Boolean(opts.suite), Boolean(previous)].filter(Boolean).length;
  check(modes < 2, 'Choose case IDs, a suite, or a previous run');
  if (opts.suite) check(Object.hasOwn(config.suites, opts.suite), 'Unknown suite ' + opts.suite);
  if (previous) check(previous.status !== 'running', 'The previous run did not finish');
  const selected = previous ? previous.results.filter((result) => result.status === 'failed').map((result) => result.id)
    : opts.suite ? config.suites[opts.suite] : ids.length ? ids : config.tests.map((test) => test.id);
  check(selected.length > 0, 'No failed cases to rerun');
  check(new Set(selected).size === selected.length, 'Each case ID can be selected once');
  const cases = new Map(config.tests.map((test) => [test.id, test]));
  for (const id of selected) check(cases.has(id), 'Unknown test ' + id);
  const environments = Object.keys(config.environments);
  const environment = opts.env || previous?.environment || (environments.includes('local') ? 'local' : environments[0]);
  check(Object.hasOwn(config.environments, environment), 'Unknown environment ' + environment);

  const started = new Date();
  const runId = started.toISOString().replace(/[^0-9]/g, '') + '-' + randomUUID().slice(0, 8);
  const dir = path.join(reportRoot(root), runId);
  await fs.mkdir(dir, { recursive: true, mode: 0o700 });
  const report = {
    runId, status: 'running', environment, selected, startedAt: started.toISOString(),
    results: [], summary: { passed: 0, failed: 0 },
  };
  await saveReport(dir, report);
  const results = [];
  const baseUrl = config.environments[environment].baseUrl;
  let next = 0;
  let stopped = false;
  let pendingSave = Promise.resolve();

  async function work() {
    while (!stopped && next < selected.length) {
      const index = next++;
      const id = selected[index];
      const test = cases.get(id);
      const kind = test.flow ? 'browser' : 'api';
      const start = Date.now();
      const caseDir = path.join(dir, id);
      if (test.flow) await fs.mkdir(caseDir, { mode: 0o700 });
      const result = test.flow ? await browserTest(test, baseUrl, root, caseDir, !opts['no-trace']) : await apiTest(test, baseUrl);
      results[index] = { id, kind, durationMs: Date.now() - start, ...result };
      report.results = results.filter(Boolean);
      report.summary[result.status]++;
      if (!opts.json) console.log(`${result.status.toUpperCase()} ${id}${result.error ? '\n' + result.error : ''}`);

      // Each write uses the counts and results from the same completion.
      const snapshot = { ...report, summary: { ...report.summary } };
      pendingSave = pendingSave.then(() => saveReport(dir, snapshot));
      await pendingSave;
    }
  }

  const workers = Array.from({ length: Math.min(jobs, selected.length) }, () => work().catch((error) => {
    stopped = true;
    throw error;
  }));
  const failure = (await Promise.allSettled(workers)).find(({ status }) => status === 'rejected');
  if (failure) throw failure.reason;
  report.status = report.summary.failed ? 'failed' : 'passed';
  report.finishedAt = new Date().toISOString();
  await saveReport(dir, report);
  return report;
}

async function main() {
  const { values: opts, positionals: [command, ...args] } = parseArgs({ options, allowPositionals: true });
  if (opts.version) return console.log(require('../package.json').version);
  if (!command || opts.help || command === 'help') return console.log(help.trim());
  check(['generate', 'import-openapi', 'plan', 'apply', 'list', 'run', 'diagnose', 'history', 'report'].includes(command), 'Unknown command ' + command);

  const file = path.resolve(opts.project);
  const root = path.dirname(file);
  const print = (data, text) => console.log(opts.json ? JSON.stringify(data, null, 2) : text);

  if (command === 'generate') {
    check(args.length === 1 && args[0].trim(), 'Usage: pwtest generate "<requirement>"');
    const result = await generate(file, root, opts, args[0]);
    return print(result, `Draft: ${result.draft}\nAdded: ${result.added.join(', ')}`);
  }

  if (command === 'import-openapi') {
    check(args.length === 1, 'Usage: pwtest import-openapi <spec>');
    const result = await importOpenApi(file, root, path.resolve(args[0]), opts);
    const skipped = result.skipped.map(({ method, path, reason }) => `Skipped ${method ? method + ' ' : ''}${path} · ${reason}`);
    return print(result, [`Draft: ${result.draft}`, `Environment: ${result.environment}`,
      `Added: ${result.added.join(', ')}`, ...skipped].join('\n'));
  }

  if (command === 'plan' || command === 'apply') {
    check(args.length === 1, `Usage: pwtest ${command} <draft.json>`);
    const { proposed, changes } = await preview(file, root, path.resolve(args[0]));
    if (command === 'apply') await writeJson(file, proposed);
    return print({ file, changes, proposed: testList(proposed) },
      [command === 'plan' ? 'Proposed changes' : 'Saved ' + file,
        ...['added', 'updated', 'removed'].map((name) => name + ': ' + (changes[name].join(', ') || 'none')),
        'Environments: ' + Object.keys(proposed.environments).join(', ') + (changes.environmentsChanged ? ' (changed)' : ''),
        'Suites: ' + (Object.keys(proposed.suites).join(', ') || 'none') + (changes.suitesChanged ? ' (changed)' : ''),
        ...testList(proposed).map((test) => `${test.id} (${test.kind})${test.title ? ' · ' + test.title : ''}`),
      ].join('\n'));
  }

  if (command === 'diagnose') {
    check(args.length <= 2, 'Usage: pwtest diagnose [run-id] [case-id]');
    const [runId = 'latest', caseId] = args;
    const result = await diagnose(file, root, runId, caseId);
    const rerunArgs = caseId ? ['run', caseId, '--env', result.environment] : ['run', '--failed-from', result.runId];
    if (opts.project !== PROJECT) rerunArgs.push('--project', file);
    const rerun = ['pwtest', ...rerunArgs].map((arg) => /^[a-zA-Z0-9_./-]+$/.test(arg)
      ? arg : "'" + arg.replaceAll("'", "'\"'\"'") + "'").join(' ');
    const findings = result.findings.map(({ caseId, category, evidence, explanation, patch }) =>
      [`${caseId} (${category})`, evidence, explanation, patch || 'No patch proposed.'].join('\n'));
    return print({ ...result, rerunArgs }, [...findings, 'Rerun after review', rerun].join('\n\n'));
  }

  if (command === 'history' || command === 'report') {
    check(args.length <= (command === 'report' ? 1 : 0), 'Too many arguments');
    if (command === 'history') {
      const summaries = (await history(root)).map(({ runId, status, environment, summary }) =>
        ({ runId, status, environment, summary }));
      return print(summaries, summaries.map((run) => `${run.runId} ${run.environment} ${run.status}`).join('\n') || 'No saved runs');
    }
    const report = await getReport(root, args[0] || 'latest');
    return print(report, path.join(reportRoot(root), report.runId, 'report.html'));
  }

  const config = await loadProject(file, root);
  if (command === 'list') {
    check(args.length === 0, 'List takes no case IDs');
    const tests = testList(config);
    return print({ environments: config.environments, suites: config.suites, tests },
      ['Environments: ' + Object.keys(config.environments).join(', '),
        ...Object.entries(config.suites).map(([name, ids]) => `Suite ${name}: ${ids.join(', ')}`),
        ...tests.map((test) => `${test.id} (${test.kind})`)].join('\n'));
  }

  const report = await execute(config, root, opts, args);
  print(report, `Run ${report.runId} · ${report.summary.passed} passed, ${report.summary.failed} failed\n` +
    path.join(reportRoot(root), report.runId, 'report.html'));
  process.exitCode = report.summary.failed ? 1 : 0;
}

main().catch((error) => {
  if (process.argv.includes('--json')) console.log(JSON.stringify({ error: error.message }));
  else console.error('pwtest: ' + error.message);
  process.exitCode = 2;
});
