'use strict';

const { execFile } = require('node:child_process');
const { promisify } = require('node:util');

const run = promisify(execFile);

async function askCodex(root, task, prompt, { images = [], schema } = {}) {
  const args = ['-a', 'never', 'exec', '--sandbox', 'read-only',
    '--skip-git-repo-check', '--ephemeral', '--ignore-user-config', '--color', 'never',
    ...images.flatMap((image) => ['--image', image]),
    ...(schema ? ['--output-schema', schema] : []), '-'];
  const result = run('codex', args, { cwd: root, timeout: 180_000 });
  result.child.stdin.on('error', () => {}); // The subprocess error supplies the failure.
  result.child.stdin.end(prompt);
  let stdout;
  try {
    ({ stdout } = await result);
  } catch (error) {
    if (error.code === 'ENOENT') throw new Error('Install Codex and put it on PATH');
    if (error.killed) throw new Error(`Codex ${task} timed out`);
    throw new Error(`Codex ${task} failed. Check that \`codex exec\` works in this project.`);
  }
  try {
    const body = stdout.trim();
    return JSON.parse(body.match(/^```(?:json)?\s+([\s\S]+?)\s*```$/)?.[1] || body);
  } catch {
    throw new Error(`Codex returned invalid JSON for ${task}`);
  }
}

module.exports = { askCodex };
