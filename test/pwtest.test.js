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

function call(cwd, args) {
  return new Promise((resolve, reject) => {
    execFile(process.execPath, [cli, ...args, '--json'], { cwd, timeout: 30_000 }, (error, stdout, stderr) => {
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
