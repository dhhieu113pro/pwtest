'use strict';

const assert = require('node:assert/strict');
const { test } = require('node:test');
const { execFile } = require('node:child_process');
const { promisify } = require('node:util');
const fs = require('node:fs/promises');
const http = require('node:http');
const os = require('node:os');
const path = require('node:path');
const { once } = require('node:events');

const cli = path.join(__dirname, '..', 'bin', 'pwtest.js');
const run = promisify(execFile);

async function pwtest(root, ...args) {
  let result;
  try {
    result = await run(process.execPath, [cli, ...args, '--json'], { cwd: root, timeout: 20_000 });
  } catch (error) {
    if (!error.stdout) throw error;
    result = error;
  }
  return { code: result.code || 0, data: JSON.parse(result.stdout) };
}

test('API workflows pass typed response values and report schema failures', async (t) => {
  const root = await fs.mkdtemp(path.join(os.tmpdir(), 'pwtest-workflow-'));
  t.after(() => fs.rm(root, { recursive: true, force: true }));
  const server = http.createServer(async (req, res) => {
    if (req.url === '/api/create') {
      res.writeHead(201).end(JSON.stringify({ id: 'a/b?', flags: [true, false], token: 'example-session' }));
      return;
    }
    if (req.method === 'POST' && req.url === '/api/items/a%2Fb%3F'
        && req.headers.authorization === 'Bearer example-session') {
      let body = '';
      for await (const chunk of req) body += chunk;
      const received = JSON.parse(body);
      res.writeHead(200).end(JSON.stringify({ received, count: received.flags.length }));
      return;
    }
    res.writeHead(404).end('{}');
  }).listen(0, '127.0.0.1');
  t.after(() => new Promise((resolve) => server.close(resolve)));
  await once(server, 'listening');
  const file = path.join(root, 'pwtest.json');
  const config = {
    version: 1,
    environments: { local: { baseUrl: 'http://127.0.0.1:' + server.address().port } },
    tests: [{ id: 'chain', requests: [
      { method: 'POST', path: '/api/create', expect: { status: 201 }, save: { item: 'id', flags: 'flags', token: 'token' } },
      { method: 'POST', path: '/api/items/{{vars.item}}', headers: { Authorization: 'Bearer {{vars.token}}' },
        body: { flags: '{{vars.flags}}', note: 'Item {{vars.item}}' },
        expect: { status: 200, json: { 'received.note': 'Item a/b?' }, schema: {
          type: 'object', required: ['count', 'received'], properties: { count: { type: 'integer', minimum: 2 } },
        } } },
    ] }],
  };
  const save = () => fs.writeFile(file, JSON.stringify(config));
  await save();
  let result = await pwtest(root, 'run');
  assert.equal(result.code, 0, JSON.stringify(result.data));
  assert.deepEqual(result.data.results[0].steps[0].saved, ['item', 'flags', 'token']);
  assert.doesNotMatch(JSON.stringify(result.data), /example-session/);

  config.tests[0].requests[1].expect.schema.properties.count.minimum = 3;
  await save();
  result = await pwtest(root, 'run');
  assert.equal(result.code, 1);
  assert.deepEqual(result.data.results[0].steps[1].schemaErrors.map(({ path, keyword }) => ({ path, keyword })),
    [{ path: '/count', keyword: 'minimum' }]);

  config.tests[0].requests[0].save.item = 'missing';
  await save();
  result = await pwtest(root, 'run');
  assert.equal(result.code, 1);
  assert.equal(result.data.results[0].steps.length, 1);
  assert.match(result.data.results[0].error, /could not save "item"/i);
});

test('OpenAPI import drafts documented operations with local response schemas', async (t) => {
  const root = await fs.mkdtemp(path.join(os.tmpdir(), 'pwtest-openapi-'));
  t.after(() => fs.rm(root, { recursive: true, force: true }));
  const server = http.createServer(async (req, res) => {
    if (req.method === 'GET' && req.url === '/v1/items/example?detail=true') {
      res.writeHead(200).end(JSON.stringify({ ready: true, next: { ready: true } }));
      return;
    }
    if (req.method === 'POST' && req.url === '/v1/items'
        && req.headers['content-type'] === 'application/vnd.demo+json') {
      const chunks = [];
      for await (const chunk of req) chunks.push(chunk);
      res.writeHead(Buffer.concat(chunks).toString() === 'null' ? 201 : 400).end();
      return;
    }
    res.writeHead(404).end();
  }).listen(0, '127.0.0.1');
  t.after(() => new Promise((resolve) => server.close(resolve)));
  await once(server, 'listening');
  const baseUrl = 'http://127.0.0.1:' + server.address().port;
  const spec = path.join(root, 'api.yaml');
  await fs.writeFile(spec, `openapi: 3.1.0
servers:
  - url: /v1
paths:
  /items/{id}:
    parameters:
      - name: id
        in: path
        required: true
        schema: { type: string, default: example }
    get:
      operationId: get-item
      parameters:
        - name: detail
          in: query
          required: true
          example: true
          schema: { type: boolean }
      responses:
        '200':
          $ref: '#/components/responses/Ready'
  /items:
    post:
      operationId: create-item
      requestBody:
        required: true
        content:
          application/vnd.demo+json:
            example: null
      responses:
        '201': { description: Created }
  /default-only:
    get:
      responses:
        default: { description: No specific status }
components:
  responses:
    Ready:
      description: Ready
      content:
        application/json:
          schema:
            $ref: '#/components/schemas/Item'
  schemas:
    Item:
      type: object
      required: [ready]
      properties:
        ready: { type: boolean }
        next: { $ref: '#/components/schemas/Item' }
`);
  const generated = await pwtest(root, 'import-openapi', 'api.yaml', '--base-url', baseUrl);
  assert.equal(generated.code, 0, JSON.stringify(generated.data));
  assert.deepEqual(generated.data.added, ['get-item', 'create-item']);
  assert.deepEqual(generated.data.skipped.map(({ path }) => path), ['/default-only']);
  const { draft } = generated.data;
  const file = path.join(root, 'pwtest.json');
  await assert.rejects(fs.stat(file), { code: 'ENOENT' });
  assert.deepEqual((await pwtest(root, 'plan', draft)).data.changes.added, generated.data.added);
  assert.equal((await pwtest(root, 'apply', draft)).code, 0);
  assert.deepEqual((await pwtest(root, 'run')).data.summary, { passed: 2, failed: 0 });

  const original = await fs.readFile(file, 'utf8');
  const extended = await pwtest(root, 'import-openapi', 'api.yaml');
  assert.deepEqual(extended.data.added, ['get-item-2', 'create-item-2']);
  assert.deepEqual((await pwtest(root, 'plan', extended.data.draft)).data.changes.removed, []);
  assert.equal(await fs.readFile(file, 'utf8'), original);
});

test('parallel workers overlap independent cases and keep saved results in selection order', async (t) => {
  const root = await fs.mkdtemp(path.join(os.tmpdir(), 'pwtest-parallel-'));
  t.after(() => fs.rm(root, { recursive: true, force: true }));
  const queued = Promise.withResolvers();
  const slowEntered = Promise.withResolvers();
  let slowResponse;
  let active = 0;
  let peak = 0;
  const server = http.createServer((req, res) => {
    active++;
    peak = Math.max(peak, active);
    res.once('finish', () => active--);
    if (req.url === '/slow') {
      slowResponse = res;
      slowEntered.resolve();
      return;
    }
    if (req.url === '/fast') {
      slowEntered.promise.then(() => res.writeHead(500).end('{}'));
      return;
    }
    if (req.url === '/queued') queued.resolve();
    res.writeHead(200).end('{}');
  }).listen(0, '127.0.0.1');
  t.after(() => new Promise((resolve) => { server.close(resolve); server.closeAllConnections(); }));
  await once(server, 'listening');

  const ids = ['slow', 'fast', 'queued'];
  await fs.writeFile(path.join(root, 'pwtest.json'), JSON.stringify({
    version: 1,
    environments: { local: { baseUrl: 'http://127.0.0.1:' + server.address().port } },
    suites: { smoke: ids },
    tests: ids.map((id) => ({ id, requests: [{ path: '/' + id, expect: { status: 200 } }] })),
  }));

  const run = pwtest(root, 'run', '--suite', 'smoke', '--jobs', '2');
  try {
    await Promise.race([queued.promise, run.then(({ data }) => assert.fail(JSON.stringify(data)))]);
    const progress = await pwtest(root, 'report', 'latest');
    assert.equal(progress.code, 0);
    assert.equal(progress.data.status, 'running');
    assert.equal(progress.data.results[0].id, 'fast');
    assert.equal(progress.data.summary.failed, 1);
    assert.equal(progress.data.summary.passed + progress.data.summary.failed, progress.data.results.length);
  } finally {
    slowResponse?.writeHead(200).end('{}');
  }
  const completed = await run;
  assert.equal(peak, 2);
  assert.equal(completed.code, 1);
  assert.deepEqual(completed.data.results.map(({ id }) => id), ids);
  assert.deepEqual(completed.data.summary, { passed: 2, failed: 1 });
  assert.deepEqual((await pwtest(root, 'report', completed.data.runId)).data, completed.data);

  const rerun = await pwtest(root, 'run', '--failed-from', completed.data.runId, '--jobs', '3');
  assert.equal(rerun.code, 1);
  assert.deepEqual(rerun.data.selected, ['fast']);

  const invalid = await pwtest(root, 'run', '--jobs', '0');
  assert.equal(invalid.code, 2);
  assert.match(invalid.data.error, /positive integer/);
  assert.equal((await pwtest(root, 'history')).data.length, 2);
});
