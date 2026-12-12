'use strict';

const { execFile } = require('node:child_process');
const { isDeepStrictEqual } = require('node:util');
const { readdir } = require('node:fs/promises');
const path = require('node:path');

function browserTest(test, baseUrl, root, dir) {
  const command = process.env.PWTEST_PWTERM || 'pwterm';
  const args = ['run', path.resolve(root, test.flow), '--var', 'baseUrl=' + baseUrl];
  return new Promise((resolve) => {
    execFile(command, args, {
      cwd: dir,
      timeout: 120_000,
      maxBuffer: 512 * 1024,
      env: { ...process.env, NO_COLOR: '1', PLAYWRIGHT_BROWSERS_PATH: '0', FLASHWRIGHT_SESSION: '0' },
    }, async (error, stdout, stderr) => {
      const screenshots = await readdir(path.join(dir, 'pwterm-failures')).catch(() => []);
      resolve({
        status: error ? 'failed' : 'passed',
        output: stdout.trim(),
        ...(error && { error: stderr.trim() || (error.code === 'ENOENT' ? 'pwterm executable was not found' : error.message) }),
        artifacts: screenshots.filter((file) => file.endsWith('.png')).map((file) => path.join(test.id, 'pwterm-failures', file)),
      });
    });
  });
}

function requestHeaders(values) {
  const headers = new Headers();
  for (const [name, text] of Object.entries(values || {})) {
    headers.set(name, text.replace(/\{\{env\.([A-Z_][A-Z0-9_]*)\}\}/gi, (_, key) => {
      if (!Object.hasOwn(process.env, key)) throw new Error('Missing environment variable ' + key);
      return process.env[key];
    }));
  }
  return headers;
}

async function boundedJson(response) {
  const chunks = [];
  let size = 0;
  for await (const chunk of response.body || []) {
    size += chunk.length;
    if (size > 1024 * 1024) throw new Error('Response JSON exceeds 1 MiB');
    chunks.push(chunk);
  }
  return JSON.parse(Buffer.concat(chunks).toString());
}

function jsonField(value, field) {
  for (const part of field.split('.')) {
    if (value === null || typeof value !== 'object' || !Object.hasOwn(value, part)) return undefined;
    value = value[part];
  }
  return value;
}

async function apiTest(test, baseUrl) {
  const steps = [];
  for (const request of test.requests) {
    const method = request.method || 'GET';
    const step = { method, path: request.path, status: 'failed' };
    steps.push(step);
    try {
      const headers = requestHeaders(request.headers);
      if (request.body !== undefined && !headers.has('content-type')) headers.set('content-type', 'application/json');
      const address = new URL(request.path, baseUrl);
      if (address.origin !== baseUrl) throw new Error('API request left the selected environment');
      const response = await fetch(address, {
        method, headers, body: JSON.stringify(request.body),
        redirect: 'manual', signal: AbortSignal.timeout(10_000),
      });
      try {
        step.httpStatus = response.status;
        if (response.status !== request.expect.status) {
          throw new Error(`Expected HTTP ${request.expect.status}, received ${response.status}`);
        }
        if (request.expect.json) {
          const actual = await boundedJson(response);
          for (const [field, expected] of Object.entries(request.expect.json)) {
            const value = jsonField(actual, field);
            if (!isDeepStrictEqual(value, expected)) {
              step.assertion = { field, expected, actual: value, missing: value === undefined };
              throw new Error(`JSON assertion failed for "${field}"`);
            }
          }
        }
      } finally {
        if (response.body && !response.body.locked) await response.body.cancel().catch(() => {});
      }
      step.status = 'passed';
    } catch (err) {
      step.error = err.message;
      return { status: 'failed', error: step.error, steps };
    }
  }
  return { status: 'passed', steps };
}

module.exports = { browserTest, apiTest };
