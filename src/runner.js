'use strict';

const { execFile } = require('node:child_process');
const { isDeepStrictEqual } = require('node:util');
const { readdir } = require('node:fs/promises');
const path = require('node:path');
const { compileSchema } = require('./schema');

function runPwterm(args, dir) {
  const command = process.env.PWTEST_PWTERM || 'pwterm';
  return new Promise((resolve) => {
    execFile(command, args, {
      cwd: dir,
      timeout: 120_000,
      maxBuffer: 512 * 1024,
      env: { ...process.env, NO_COLOR: '1', PLAYWRIGHT_BROWSERS_PATH: '0', FLASHWRIGHT_SESSION: '0' },
    }, (error, stdout, stderr) => resolve({ error, stdout: stdout.trim(), stderr: stderr.trim() }));
  });
}

function readFlowReport(stdout) {
  try {
    const report = JSON.parse(stdout);
    if (report?.version === 1 && Array.isArray(report.steps)
      && (report.status === 'passed' || report.status === 'failed')) return report;
  } catch {
    // Older pwterm releases return terminal output.
  }
  return null;
}

async function browserTest(test, baseUrl, root, dir, traceOnFailure) {
  const args = ['run', path.resolve(root, test.flow), '--var', 'baseUrl=' + baseUrl, '--json'];
  let result = await runPwterm(traceOnFailure ? [...args, '--trace-on-failure'] : args, dir);
  // The older CLI rejects this flag before it launches the browser.
  if (traceOnFailure && result.error?.code === 2 && !result.stdout
    && /unknown option: --trace-on-failure$/.test(result.stderr)) {
    result = await runPwterm(args, dir);
  }

  const { error, stdout, stderr } = result;
  const report = readFlowReport(stdout);
  const failed = Boolean(error) || report?.status === 'failed';
  const evidenceDir = path.join(dir, 'pwterm-failures');
  const evidence = await readdir(evidenceDir, { withFileTypes: true }).catch(() => []);
  const reportedPaths = new Set(Object.values(report?.artifacts || {}));
  const artifacts = evidence.filter((file) => file.isFile()
    && (report ? reportedPaths.has(path.join(evidenceDir, file.name)) : file.name.endsWith('.png')))
    .map((file) => path.join(test.id, 'pwterm-failures', file.name)).sort();
  return {
    status: failed ? 'failed' : 'passed',
    ...(report ? { steps: report.steps } : { output: stdout }),
    ...(failed && { error: report?.error || stderr || (error?.code === 'ENOENT'
      ? 'pwterm executable was not found' : error?.message || 'pwterm reported a failure') }),
    ...(report?.traceError && { traceError: report.traceError }),
    artifacts,
  };
}

const variablePattern = /\{\{vars\.([A-Za-z0-9][A-Za-z0-9_-]{0,63})\}\}/g;

function getVariable(variables, name) {
  if (!variables.has(name)) throw new Error(`Missing response variable "${name}"`);
  return variables.get(name);
}

function variableText(value, name) {
  if (value === null || typeof value === 'object') {
    throw new Error(`Response variable "${name}" must be a string, number, or boolean in text`);
  }
  return String(value);
}

function substitute(text, variables, encode = (value) => value) {
  return text.replace(variablePattern, (_, name) => encode(variableText(getVariable(variables, name), name)));
}

function substituteBody(body, variables) {
  if (typeof body === 'string') {
    const match = body.match(/^\{\{vars\.([A-Za-z0-9][A-Za-z0-9_-]{0,63})\}\}$/);
    return match?.[0] === body ? getVariable(variables, match[1]) : substitute(body, variables);
  }
  if (Array.isArray(body)) return body.map((value) => substituteBody(value, variables));
  if (body !== null && typeof body === 'object') {
    return Object.fromEntries(Object.entries(body).map(([key, value]) => [key, substituteBody(value, variables)]));
  }
  return body;
}

function requestHeaders(values, variables) {
  const headers = new Headers();
  for (const [name, text] of Object.entries(values || {})) {
    const value = text.replace(/\{\{(env\.([A-Z_][A-Z0-9_]*)|vars\.([A-Za-z0-9][A-Za-z0-9_-]{0,63}))\}\}/gi, (_, _token, env, variable) => {
      if (variable) return variableText(getVariable(variables, variable), variable);
      if (!Object.hasOwn(process.env, env)) throw new Error('Missing environment variable ' + env);
      return process.env[env];
    });
    try {
      headers.set(name, value);
    } catch {
      throw new Error(`Invalid HTTP header "${name}"`);
    }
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
  const variables = new Map();
  for (const request of test.requests) {
    const method = request.method || 'GET';
    const step = { method, path: request.path, status: 'failed' };
    steps.push(step);
    try {
      const headers = requestHeaders(request.headers, variables);
      if (request.body !== undefined && !headers.has('content-type')) headers.set('content-type', 'application/json');
      const address = new URL(substitute(request.path, variables, encodeURIComponent), baseUrl);
      if (address.origin !== baseUrl) throw new Error('API request left the selected environment');
      const response = await fetch(address, {
        method, headers, body: JSON.stringify(substituteBody(request.body, variables)),
        redirect: 'manual', signal: AbortSignal.timeout(10_000),
      });
      try {
        step.httpStatus = response.status;
        if (response.status !== request.expect.status) {
          throw new Error(`Expected HTTP ${request.expect.status}, received ${response.status}`);
        }
        const fields = Object.entries(request.expect.json || {});
        const saved = Object.entries(request.save || {});
        const schema = request.expect.schema;
        if (request.expect.json || saved.length || schema !== undefined) {
          const actual = await boundedJson(response);
          for (const [field, expected] of fields) {
            const value = jsonField(actual, field);
            if (!isDeepStrictEqual(value, expected)) {
              step.assertion = { field, expected, actual: value, missing: value === undefined };
              throw new Error(`JSON assertion failed for "${field}"`);
            }
          }
          if (schema !== undefined) {
            const validate = compileSchema(schema);
            if (!validate(actual)) {
              step.schemaErrors = validate.errors.map(({ instancePath, keyword, message }) =>
                ({ path: instancePath, keyword, message }));
              throw new Error('Response JSON schema validation failed');
            }
          }
          for (const [name, field] of saved) {
            const value = field === '' ? actual : jsonField(actual, field);
            if (value === undefined) throw new Error(`Could not save "${name}": JSON field "${field}" is missing`);
            variables.set(name, value);
          }
          if (saved.length) step.saved = saved.map(([name]) => name);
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
