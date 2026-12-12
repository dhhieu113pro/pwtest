'use strict';

const fs = require('node:fs/promises');
const path = require('node:path');
const { randomUUID } = require('node:crypto');
const { compileSchema } = require('./schema');

const PROJECT = 'pwtest.json';
const ID = /^[a-zA-Z0-9][a-zA-Z0-9_-]{0,63}$/;
const isRecord = (value) => value !== null && typeof value === 'object' && !Array.isArray(value);

function check(condition, message) {
  if (!condition) throw new Error(message);
}

async function readJson(file) {
  return JSON.parse(await fs.readFile(file, 'utf8'));
}

async function writeJson(file, data) {
  const temp = file + '.' + randomUUID() + '.tmp';
  try {
    await fs.writeFile(temp, JSON.stringify(data, null, 2) + '\n', { flag: 'wx', mode: 0o600 });
    await fs.rename(temp, file);
  } finally {
    await fs.rm(temp, { force: true });
  }
}

function origin(value) {
  let url;
  try {
    url = new URL(value);
  } catch {
    throw new Error('Use an HTTP or HTTPS origin for each environment');
  }
  check(['http:', 'https:'].includes(url.protocol) && !url.username && !url.password
    && url.pathname === '/' && !url.search && !url.hash, 'Use an HTTP or HTTPS origin with no path or credentials');
  return url.origin;
}

function validateRequest(request, id) {
  check(isRecord(request) && typeof request.path === 'string' && request.path.startsWith('/')
    && !request.path.startsWith('//') && !request.path.includes('\\')
    && new URL(request.path, 'http://pwtest.invalid').origin === 'http://pwtest.invalid',
  `Test "${id}" needs an API path on its environment's origin`);
  check(request.method === undefined || /^(GET|HEAD|POST|PUT|PATCH|DELETE|OPTIONS)$/.test(request.method),
    `Invalid HTTP method in test "${id}"`);
  check(request.body === undefined || !['GET', 'HEAD'].includes(request.method || 'GET'),
    `A GET or HEAD test cannot send a body in "${id}"`);
  check(isRecord(request.expect) && Number.isInteger(request.expect.status)
    && request.expect.status >= 100 && request.expect.status <= 599,
  `Test "${id}" needs an expected HTTP status`);
  if (request.expect.json !== undefined) check(isRecord(request.expect.json), `Expected JSON fields must be an object in "${id}"`);
  if (request.expect.schema !== undefined) {
    try {
      compileSchema(request.expect.schema);
    } catch (error) {
      throw new Error(`Invalid response schema in "${id}": ${error.message}`);
    }
  }
  if (request.save !== undefined) {
    check(isRecord(request.save) && Object.entries(request.save).every(([name, field]) =>
      ID.test(name) && typeof field === 'string' && (field === '' || field.split('.').every(Boolean))),
    `Saved response fields in "${id}" must map variable names to dotted JSON fields`);
  }
  if (request.headers !== undefined) {
    check(isRecord(request.headers) && Object.values(request.headers).every((value) => typeof value === 'string'),
      `Headers must be strings in "${id}"`);
  }
}

async function loadProject(file, root) {
  const config = await readJson(file);
  check(isRecord(config) && config.version === 1, 'Expected a pwtest project with version 1');
  check(isRecord(config.environments) && Object.keys(config.environments).length, 'Define at least one environment');
  for (const [name, env] of Object.entries(config.environments)) {
    check(ID.test(name) && isRecord(env), 'Invalid environment');
    env.baseUrl = origin(env.baseUrl);
  }
  check(Array.isArray(config.tests) && config.tests.length, 'Define at least one test');
  const ids = new Set();
  const realRoot = await fs.realpath(root);
  for (const test of config.tests) {
    check(isRecord(test) && typeof test.id === 'string' && ID.test(test.id) && !ids.has(test.id),
      'Test IDs must be unique and contain only letters, digits, hyphens or underscores');
    ids.add(test.id);
    if (test.flow !== undefined) {
      check(test.requests === undefined && typeof test.flow === 'string' && /\.(?:ya?ml|json)$/i.test(test.flow),
        `Test "${test.id}" needs one YAML or JSON browser flow`);
      check(!path.isAbsolute(test.flow), `Use a project-relative flow path in "${test.id}"`);
      const realFlow = await fs.realpath(path.resolve(root, test.flow));
      const rel = path.relative(realRoot, realFlow);
      check(rel && !rel.startsWith('..' + path.sep) && rel !== '..' && !path.isAbsolute(rel)
        && (await fs.stat(realFlow)).isFile(), `Flow in "${test.id}" must be a file inside the project`);
    } else {
      check(Array.isArray(test.requests) && test.requests.length, `Test "${test.id}" needs one or more API requests`);
      for (const request of test.requests) validateRequest(request, test.id);
    }
  }
  config.suites ??= {};
  check(isRecord(config.suites), 'Suites must map names to test IDs');
  for (const [suite, cases] of Object.entries(config.suites)) {
    check(ID.test(suite) && Array.isArray(cases) && cases.length
      && new Set(cases).size === cases.length && cases.every((id) => ids.has(id)),
    `Suite "${suite}" needs a list of unique, known test IDs`);
  }
  return config;
}

module.exports = { PROJECT, ID, isRecord, check, origin, readJson, writeJson, validateRequest, loadProject };
