'use strict';

const path = require('node:path');
const fs = require('node:fs/promises');
const { ID, check, readJson, writeJson } = require('./project');

function escapeHtml(value) {
  return String(value).replace(/[&<>"']/g, (char) => ({
    '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;',
  })[char]);
}

function render(report) {
  const rows = report.results.map((result) => {
    const browser = result.kind === 'browser';
    const details = [result.error, result.traceError && 'Trace: ' + result.traceError, result.output,
      !browser && result.steps && JSON.stringify(result.steps, null, 2)].filter(Boolean).join('\n\n');
    const steps = browser && result.steps?.length ? `<ol>${result.steps.map((step) =>
      `<li><code>${escapeHtml(step.action)}</code> · ${escapeHtml(step.status)} · ${escapeHtml(step.durationMs)} ms</li>`
    ).join('')}</ol>` : '';
    const links = (result.artifacts || []).map((file) =>
      `<a href="${file.split(path.sep).map(encodeURIComponent).join('/')}">${file.endsWith('.zip') ? 'Playwright trace' : 'Failure screenshot'}</a>`
    ).join(' ');
    return `<article><h2>${escapeHtml(result.id)} <span class="${result.status}">${result.status}</span></h2>
      <p>${browser ? 'Browser' : 'API'} · ${result.durationMs} ms ${links}</p>
      ${steps || details ? `<details${result.status === 'failed' ? ' open' : ''}><summary>Details</summary>
      ${steps}${details ? `<pre>${escapeHtml(details)}</pre>` : ''}</details>` : ''}
      </article>`;
  }).join('\n');
  return `<!doctype html>
<html lang="en"><head><meta charset="utf-8"><meta name="viewport" content="width=device-width,initial-scale=1">
<title>pwtest run</title><style>
  :root{color-scheme:light dark;font:1rem system-ui,sans-serif}body{max-width:50rem;margin:2rem auto;padding:0 1rem}
  h1{margin-bottom:.25rem}article{border:1px solid #81878c;border-radius:.65rem;padding:.8rem;margin:1rem 0}
  h2{font-size:1rem;margin:0}.passed,.failed{font-size:.85rem;border-radius:.3rem;padding:.2rem .4rem}
  .passed{background:#c4f0d7;color:#075b37}.failed{background:#ffdbd7;color:#831b11}
  pre{white-space:pre-wrap;overflow-wrap:anywhere}a{margin-left:.5rem}
</style></head><body>
<h1>pwtest run</h1>
<p>${escapeHtml(report.runId)} · ${escapeHtml(report.environment)} · ${escapeHtml(report.status)}</p>
<p>${report.summary.passed} passed · ${report.summary.failed} failed · ${report.selected.length} selected</p>
${rows}
</body></html>`;
}

function reportRoot(projectRoot) {
  return path.join(projectRoot, '.pwtest', 'runs');
}

async function history(projectRoot) {
  const root = reportRoot(projectRoot);
  let entries;
  try {
    entries = await fs.readdir(root, { withFileTypes: true });
  } catch (error) {
    if (error.code === 'ENOENT') return [];
    throw error;
  }
  const runs = [];
  for (const entry of entries.filter((entry) => entry.isDirectory()).sort((a, b) => b.name.localeCompare(a.name))) {
    try {
      runs.push(await readJson(path.join(root, entry.name, 'report.json')));
    } catch (error) {
      if (error.code !== 'ENOENT') throw error;
    }
  }
  return runs;
}

async function getReport(projectRoot, id) {
  if (id === 'latest') {
    const [first] = await history(projectRoot);
    check(first, 'There are no saved runs');
    return first;
  }
  check(ID.test(id), 'Invalid run ID');
  return readJson(path.join(reportRoot(projectRoot), id, 'report.json'));
}

async function saveReport(dir, report) {
  await writeJson(path.join(dir, 'report.json'), report);
  await fs.writeFile(path.join(dir, 'report.html'), render(report), { mode: 0o600 });
}

module.exports = { reportRoot, history, getReport, saveReport };
