'use strict';

const assert = require('node:assert/strict');
const { test } = require('node:test');
const { execFile } = require('node:child_process');
const { once } = require('node:events');
const fs = require('node:fs/promises');
const os = require('node:os');
const path = require('node:path');
const { createDemoServer } = require('../examples/counter/server.js');

const cli = path.join(__dirname, '..', 'bin', 'pwtest.js');
const fixture = path.join(__dirname, '..', 'examples', 'counter');
const expectStructured = process.env.PWTEST_EXPECT_STRUCTURED === '1';

function call(cwd, args, env = process.env) {
  return new Promise((resolve, reject) => {
    execFile(process.execPath, [cli, ...args, '--json'], { cwd, env, timeout: 30_000 }, (error, stdout, stderr) => {
      if (!stdout) return reject(error || new Error(stderr));
      resolve({ code: error ? error.code : 0, data: JSON.parse(stdout) });
    });
  });
}

test('plan, apply, run and rerun local browser and API tests', async () => {
  const server = createDemoServer().listen(0, '127.0.0.1');
  const root = await fs.mkdtemp(path.join(os.tmpdir(), 'pwtest-'));
  try {
    if (!server.listening) await once(server, 'listening');
    await fs.cp(path.join(fixture, 'flows'), path.join(root, 'flows'), { recursive: true });
    const draft = JSON.parse(await fs.readFile(path.join(fixture, 'pwtest.json'), 'utf8'));
    draft.environments.local.baseUrl = 'http://127.0.0.1:' + server.address().port;
    await fs.writeFile(path.join(root, 'draft.json'), JSON.stringify(draft));

    const plan = await call(root, ['plan', 'draft.json']);
    assert.equal(plan.code, 0);
    assert.deepEqual(plan.data.changes.added, ['counter', 'api-status']);
    await assert.rejects(fs.stat(path.join(root, 'pwtest.json')), { code: 'ENOENT' });
    assert.equal((await call(root, ['apply', 'draft.json'])).code, 0);

    const passed = await call(root, ['run', '--suite', 'smoke']);
    assert.equal(passed.code, 0);
    assert.deepEqual(passed.data.summary, { passed: 2, failed: 0 });
    if (expectStructured) {
      assert.equal(passed.data.results[0].steps.length, 7);
      assert.ok(passed.data.results[0].steps.every(({ status }) => status === 'passed'));
      assert.deepEqual(passed.data.results[0].artifacts, []);
    }

    const flow = path.join(root, 'flows', 'counter.yaml');
    const original = await fs.readFile(flow, 'utf8');
    await fs.writeFile(flow, original.replace('Count: 2', 'Count: 3'));
    const failed = await call(root, ['run', 'counter']);
    assert.equal(failed.code, 1);
    assert.match(failed.data.results[0].error, /Step 5.*failed/);
    const reportDir = path.join(root, '.pwtest', 'runs', failed.data.runId);
    const artifacts = failed.data.results[0].artifacts;
    const screenshot = artifacts.find((file) => file.endsWith('.png'));
    assert.ok((await fs.stat(path.join(reportDir, screenshot))).size > 0);
    const html = await fs.readFile(path.join(reportDir, 'report.html'), 'utf8');
    assert.match(html, /Failure screenshot/);
    if (expectStructured) {
      const step = failed.data.results[0].steps.at(-1);
      assert.equal(step.number, 5);
      assert.equal(step.action, 'expectText');
      assert.equal(step.status, 'failed');
      assert.equal(step.assertion.expected, 'Count: 3');
      assert.equal(step.assertion.actual, 'Count: 2');
      const trace = artifacts.find((file) => file.endsWith('.zip'));
      assert.equal((await fs.readFile(path.join(reportDir, trace))).subarray(0, 4).toString('hex'), '504b0304');
      assert.match(html, /Playwright trace/);
      assert.match(html, /<code>expectText<\/code> · failed/);
    }
    assert.deepEqual((await call(root, ['report', failed.data.runId])).data, failed.data);

    await fs.writeFile(flow, original);
    const rerun = await call(root, ['run', '--failed-from', 'latest']);
    assert.equal(rerun.code, 0);
    assert.deepEqual(rerun.data.selected, ['counter']);
    assert.equal((await call(root, ['history'])).data.length, 3);

    if (expectStructured) {
      await fs.writeFile(flow, original.replace('Count: 2', 'Count: 3'));
      const noTrace = await call(root, ['run', 'counter', '--no-trace']);
      assert.equal(noTrace.code, 1);
      assert.equal(noTrace.data.results[0].steps.at(-1).status, 'failed');
      assert.deepEqual(noTrace.data.results[0].artifacts.map((file) => path.extname(file)), ['.png']);
      await fs.writeFile(flow, original);
    }

    draft.tests[1].requests[0].expect.json.ready = false;
    await fs.writeFile(path.join(root, 'draft.json'), JSON.stringify(draft));
    assert.equal((await call(root, ['apply', 'draft.json'])).code, 0);
    const mismatch = await call(root, ['run', 'api-status']);
    assert.equal(mismatch.code, 1);
    assert.deepEqual(mismatch.data.results[0].steps[0].assertion, {
      field: 'ready', expected: false, actual: true, missing: false,
    });

    draft.tests[1].requests[0].path = '//example.com/';
    await fs.writeFile(path.join(root, 'draft.json'), JSON.stringify(draft));
    assert.equal((await call(root, ['apply', 'draft.json'])).code, 2);
    assert.match((await call(root, ['list'])).data.environments.local.baseUrl, /127\.0\.0\.1/);
  } finally {
    await new Promise((resolve) => server.close(resolve));
    await fs.rm(root, { recursive: true, force: true });
  }
});

test('generate creates an editable draft and leaves the active project intact', async (t) => {
  const root = await fs.mkdtemp(path.join(os.tmpdir(), 'pwtest-generate-'));
  t.after(() => fs.rm(root, { recursive: true, force: true }));
  const codex = path.join(root, 'codex');
  await fs.writeFile(codex, `#!${process.execPath}
const fs = require('node:fs');
const prompt = fs.readFileSync(0, 'utf8');
if (!process.argv.includes('read-only') || !prompt.includes('Check reset and readiness')
    || !prompt.includes('http://127.0.0.1:4174')) process.exit(5);
process.stdout.write(process.env.DRAFT_RESPONSE);
`, { mode: 0o700 });
  const proposal = { tests: [
    { id: 'reset', title: 'Reset the counter', flow: { steps: [{ goto: '/' }, { click: '#reset' }] } },
    { id: 'ready', title: 'API readiness', requests: [{ path: '/api/status', expect: { status: 200 } }] },
  ] };
  const env = { ...process.env, PATH: root + path.delimiter + process.env.PATH, DRAFT_RESPONSE: JSON.stringify(proposal) };
  const requirement = ['generate', 'Check reset and readiness'];
  const bootstrap = [...requirement, '--base-url', 'http://127.0.0.1:4174'];
  const generated = await call(root, bootstrap, env);
  assert.equal(generated.code, 0, generated.data.error);
  const file = path.join(root, 'pwtest.json');
  await assert.rejects(fs.stat(file), { code: 'ENOENT' });
  const { draft } = generated.data;
  assert.deepEqual((await call(root, ['plan', draft])).data.changes.added, ['reset', 'ready']);
  const config = JSON.parse(await fs.readFile(draft, 'utf8'));
  const flow = JSON.parse(await fs.readFile(path.join(root, config.tests[0].flow), 'utf8'));
  assert.equal(flow.baseUrl, '{{baseUrl}}');
  assert.deepEqual(flow.steps, proposal.tests[0].flow.steps);

  config.tests[0].title = 'Reset after adding';
  config.suites.smoke = ['reset'];
  await fs.writeFile(draft, JSON.stringify(config));
  assert.equal((await call(root, ['apply', draft])).code, 0);
  const active = await fs.readFile(file, 'utf8');
  const added = await call(root, requirement, {
    ...env, DRAFT_RESPONSE: JSON.stringify({ tests: [{ ...proposal.tests[1], id: 'another-check' }] }),
  });
  assert.equal(added.code, 0, added.data.error);
  const next = JSON.parse(await fs.readFile(added.data.draft, 'utf8'));
  assert.deepEqual(next.suites, { smoke: ['reset'] });
  assert.deepEqual(next.tests.map(({ id }) => id), ['reset', 'ready', 'another-check']);
  const beforeInvalid = (await fs.readdir(root)).sort();
  for (const response of [env.DRAFT_RESPONSE, '{}', 'invalid JSON',
    JSON.stringify({ tests: [{ ...proposal.tests[1], id: '../escape' }] })]) {
    assert.equal((await call(root, requirement, { ...env, DRAFT_RESPONSE: response })).code, 2);
  }
  assert.deepEqual((await fs.readdir(root)).sort(), beforeInvalid);
  assert.equal(await fs.readFile(file, 'utf8'), active);
});

test('diagnose sends the selected failure and screenshot and returns a reviewable repair', async (t) => {
  const root = await fs.mkdtemp(path.join(os.tmpdir(), 'pwtest-diagnose-'));
  t.after(() => fs.rm(root, { recursive: true, force: true }));
  const runId = '20261212-example';
  const runDir = path.join(root, '.pwtest', 'runs', runId);
  const screenshot = path.join('counter', 'failure.png');
  const trace = path.join('counter', 'failure.zip');
  await fs.mkdir(path.join(runDir, 'counter'), { recursive: true });
  await fs.writeFile(path.join(runDir, screenshot), 'screenshot');
  await fs.writeFile(path.join(runDir, trace), 'trace');
  await fs.writeFile(path.join(runDir, 'report.json'), JSON.stringify({
    runId, environment: 'staging', status: 'failed', results: [
      { id: 'counter', kind: 'browser', status: 'failed', error: 'missing selector',
        steps: [{ number: 2, status: 'failed', action: 'click' }], artifacts: [screenshot, trace] },
      { id: 'api', kind: 'api', status: 'failed', error: 'unrelated failure' },
      { id: 'healthy', kind: 'api', status: 'passed' },
    ],
  }));
  const codex = path.join(root, 'codex');
  await fs.writeFile(codex, `#!${process.execPath}
const { readFileSync } = require('node:fs');
const prompt = readFileSync(0, 'utf8');
const image = process.argv.indexOf('--image');
if (!process.argv.includes('read-only') || !process.argv.includes('--output-schema')
    || image < 0 || !process.argv[image + 1].endsWith('failure.png')
    || !prompt.includes('missing selector') || !prompt.includes('failure.zip')
    || prompt.includes('unrelated failure')) process.exit(5);
process.stdout.write(process.env.DIAGNOSIS_RESPONSE);
`, { mode: 0o700 });
  const finding = { caseId: 'counter', category: 'test', evidence: 'The button ID changed.',
    explanation: 'The Add button still works with its current ID.', patch: '--- a/flow.json\n+++ b/flow.json' };
  const env = { ...process.env, PATH: root + path.delimiter + process.env.PATH,
    DIAGNOSIS_RESPONSE: JSON.stringify({ findings: [finding] }) };
  const diagnosis = await call(root, ['diagnose', 'latest', 'counter'], env);
  assert.equal(diagnosis.code, 0, diagnosis.data.error);
  assert.deepEqual(diagnosis.data.findings, [finding]);
  assert.deepEqual(diagnosis.data.rerunArgs, ['run', 'counter', '--env', 'staging']);
  assert.equal((await call(root, ['diagnose', runId, 'healthy'], env)).code, 2);
  assert.equal((await call(root, ['diagnose', runId, 'counter'], {
    ...env, DIAGNOSIS_RESPONSE: JSON.stringify({ findings: [{ ...finding, caseId: 'api' }] }),
  })).code, 2);
  assert.deepEqual((await fs.readdir(root)).sort(), ['.pwtest', 'codex']);
});
