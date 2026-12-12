'use strict';

const fs = require('node:fs/promises');
const path = require('node:path');
const { parse } = require('yaml');
const { check, isRecord, origin, loadProject, validateRequest, writeJson } = require('./project');

const METHODS = ['get', 'head', 'post', 'put', 'patch', 'delete', 'options'];
const DEFAULT_SERVER = 'http://pwtest.invalid';

function pointer(spec, ref) {
  check(typeof ref === 'string' && ref.startsWith('#/'), 'Only local OpenAPI references are supported');
  let value = spec;
  for (const token of decodeURIComponent(ref.slice(2)).split('/')) {
    const key = token.replaceAll('~1', '/').replaceAll('~0', '~');
    check(value && Object.hasOwn(value, key), `OpenAPI reference does not exist: ${ref}`);
    value = value[key];
  }
  return value;
}

function resolveObject(spec, value) {
  const seen = new Set();
  while (isRecord(value) && '$ref' in value) {
    check(!seen.has(value.$ref), 'Circular OpenAPI object reference');
    seen.add(value.$ref);
    value = pointer(spec, value.$ref);
  }
  return value;
}

function serverAddress(server) {
  if (!server) return new URL(DEFAULT_SERVER);
  check(typeof server.url === 'string', 'OpenAPI server needs a URL');
  const value = server.url.replace(/\{([^{}]+)\}/g, (_, name) => {
    const fallback = server.variables?.[name]?.default;
    check(typeof fallback === 'string', `OpenAPI server variable "${name}" needs a default`);
    return fallback;
  });
  const url = new URL(value, DEFAULT_SERVER);
  check(['http:', 'https:'].includes(url.protocol) && !url.username && !url.password
    && !url.search && !url.hash, 'Use an HTTP(S) server without credentials, query, or fragment');
  return url;
}

function jsonMedia(content) {
  return content?.['application/json'] || Object.entries(content || {})
    .find(([type]) => /^application\/[\w.+-]+\+json$/i.test(type))?.[1];
}

function example(spec, item) {
  if (!item) return undefined;
  if (Object.hasOwn(item, 'example')) return item.example;
  for (const entry of Object.values(item.examples || {})) {
    const value = resolveObject(spec, entry)?.value;
    if (value !== undefined) return value;
  }
  const schema = resolveObject(spec, item.schema);
  return [schema?.example, schema?.default, schema?.examples?.[0]].find((value) => value !== undefined);
}

function bundleSchema(spec, schema) {
  if (!isRecord(schema)) return schema;
  const legacy = spec.openapi.startsWith('3.0.');
  const definitions = {};
  const references = new Map();
  let namespace = 'pwtestOpenApi';
  while (Object.hasOwn(schema.$defs || {}, namespace)) namespace += '_';

  function visit(input) {
    if (!isRecord(input)) return input;
    const node = { ...input };
    if (typeof node.$ref === 'string' && node.$ref.startsWith('#/components/')) {
      const ref = node.$ref;
      if (!references.has(ref)) {
        const key = String(references.size);
        references.set(ref, key);
        definitions[key] = visit(pointer(spec, ref));
      }
      node.$ref = `#/$defs/${namespace}/$defs/${references.get(ref)}`;
    }
    if (legacy) {
      for (const bound of ['Minimum', 'Maximum']) {
        const exclusive = 'exclusive' + bound;
        const key = bound.toLowerCase();
        if (typeof node[exclusive] === 'boolean') {
          if (node[exclusive] && typeof node[key] === 'number') {
            node[exclusive] = node[key];
            delete node[key];
          } else {
            delete node[exclusive];
          }
        }
      }
    }
    for (const key of ['$defs', 'definitions', 'properties', 'patternProperties', 'dependentSchemas']) {
      if (isRecord(node[key])) node[key] = Object.fromEntries(Object.entries(node[key]).map(([name, value]) => [name, visit(value)]));
    }
    for (const key of ['allOf', 'oneOf', 'anyOf', 'prefixItems']) {
      if (Array.isArray(node[key])) node[key] = node[key].map(visit);
    }
    for (const key of ['items', 'additionalProperties', 'unevaluatedProperties', 'propertyNames',
      'unevaluatedItems', 'contains', 'not', 'if', 'then', 'else']) {
      if (isRecord(node[key])) node[key] = visit(node[key]);
    }
    return node;
  }

  const bundled = visit(schema);
  if (references.size) bundled.$defs = { ...bundled.$defs, [namespace]: { $defs: definitions } };
  return bundled;
}

function makeRequest(spec, server, route, pathItem, method, operation) {
  const responseCode = Object.keys(operation.responses || {}).sort().find((code) => /^2\d\d$/.test(code));
  check(responseCode, 'No concrete 2xx response is documented');
  const response = resolveObject(spec, operation.responses[responseCode]);
  check(isRecord(response), 'Invalid OpenAPI response');
  const override = serverAddress(operation.servers?.[0] || pathItem.servers?.[0] || spec.servers?.[0]);
  check(server.origin === DEFAULT_SERVER || override.origin === DEFAULT_SERVER || override.origin === server.origin,
    'Operation uses a different server origin');

  let requestPath = override.pathname.replace(/\/$/, '') + route;
  const headers = Object.create(null);
  const query = new URLSearchParams();
  const parameters = new Map();
  for (const entry of [...(pathItem.parameters || []), ...(operation.parameters || [])]) {
    const parameter = resolveObject(spec, entry);
    check(typeof parameter?.name === 'string', 'Invalid OpenAPI parameter');
    parameters.set(`${parameter.in}:${parameter.name}`, parameter);
  }
  for (const { in: location, name, required, ...definition } of parameters.values()) {
    if (!required && location !== 'path') continue;
    const value = example(spec, definition);
    check(['string', 'number', 'boolean'].includes(typeof value), `Required ${location} parameter "${name}" needs a scalar example or default`);
    if (location === 'path') requestPath = requestPath.replaceAll('{' + name + '}', encodeURIComponent(value));
    else if (location === 'query') query.append(name, value);
    else if (location === 'header') headers[name] = String(value);
    else throw new Error(`Unsupported required ${location} parameter "${name}"`);
  }
  check(!/[{}?#]/.test(requestPath), 'Path parameters need concrete values');
  if (query.size) requestPath += '?' + query.toString();
  const request = { method: method.toUpperCase(), path: requestPath, expect: { status: Number(responseCode) } };
  if (Object.keys(headers).length) request.headers = headers;
  const requestBody = resolveObject(spec, operation.requestBody);
  if (requestBody !== undefined) {
    const media = jsonMedia(requestBody?.content);
    const value = example(spec, media);
    check(!requestBody?.required || value !== undefined, 'Required request body needs a JSON example or default');
    if (value !== undefined) {
      request.body = value;
      const type = Object.keys(requestBody.content).find((key) => requestBody.content[key] === media);
      request.headers = { ...request.headers, 'Content-Type': type };
    }
  }
  const schema = jsonMedia(response.content)?.schema;
  if (method !== 'head' && !['204', '205'].includes(responseCode) && schema !== undefined) {
    request.expect.schema = bundleSchema(spec, schema);
  }
  return request;
}

function caseId(ids, method, route, operationId) {
  const stem = [operationId, `${method}-${route}`].filter((value) => typeof value === 'string')
    .map((value) => value.replace(/[^a-zA-Z0-9_-]+/g, '-').replace(/^[^a-zA-Z0-9]+|[-_]+$/g, '').slice(0, 64))
    .find(Boolean);
  let id = stem;
  for (let i = 2; ids.has(id); i++) {
    const suffix = '-' + i;
    id = stem.slice(0, 64 - suffix.length) + suffix;
  }
  return id;
}

async function importOpenApi(file, root, specFile, opts) {
  const raw = await fs.readFile(specFile, 'utf8');
  const spec = /\.json$/i.test(specFile) ? JSON.parse(raw) : JSON.parse(JSON.stringify(parse(raw)));
  check(/^3\.[01]\.\d+$/.test(spec?.openapi) && isRecord(spec.paths), 'Expected an OpenAPI 3.0 or 3.1 document with paths');
  const server = serverAddress(spec.servers?.[0]);
  let config = await loadProject(file, root).catch((error) => {
    if (error.code === 'ENOENT' && error.path === file) return null;
    throw error;
  });
  if (config) {
    check(opts['base-url'] === undefined, 'Use --env with an existing project');
  } else {
    const baseUrl = opts['base-url'] ?? (server.origin === DEFAULT_SERVER ? null : server.origin);
    check(baseUrl, 'Use --base-url when the OpenAPI document has no absolute server URL');
    config = { version: 1, environments: { local: { baseUrl: origin(baseUrl) } }, tests: [], suites: {} };
  }
  const names = Object.keys(config.environments);
  const environment = opts.env ?? (names.includes('local') ? 'local' : names[0]);
  check(Object.hasOwn(config.environments, environment), 'Unknown environment ' + environment);
  const added = [];
  const skipped = [];
  const ids = new Set(config.tests.map(({ id }) => id));
  for (const [route, entry] of Object.entries(spec.paths)) {
    if (!route.startsWith('/')) continue;
    let pathItem;
    try {
      pathItem = resolveObject(spec, entry);
    } catch (error) {
      skipped.push({ path: route, reason: error.message });
      continue;
    }
    for (const method of METHODS) {
      const operation = pathItem?.[method];
      if (!operation) continue;
      try {
        const id = caseId(ids, method, route, operation.operationId);
        const request = makeRequest(spec, server, route, pathItem, method, operation);
        validateRequest(request, id);
        config.tests.push({ id, title: operation.summary || `${method.toUpperCase()} ${route}`, requests: [request] });
        added.push(id);
        ids.add(id);
      } catch (error) {
        skipped.push({ method: method.toUpperCase(), path: route, reason: error.message });
      }
    }
  }
  check(added.length, 'No operations could be imported' +
    (skipped.length ? '\n' + skipped.map(({ method, path, reason }) => `${method || ''} ${path} · ${reason}`.trim()).join('\n') : ''));
  const dir = await fs.mkdtemp(path.join(root, 'pwtest-draft-'));
  const draft = path.join(dir, 'draft.json');
  try {
    await writeJson(draft, config);
  } catch (error) {
    await fs.rm(dir, { recursive: true, force: true });
    throw error;
  }
  return { draft, environment, added, skipped };
}

module.exports = { importOpenApi };
