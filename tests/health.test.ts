import assert from 'node:assert/strict';
import { chmod, mkdir, mkdtemp, readFile, readlink, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import test from 'node:test';
import { defaultHealthProbes } from '../packages/cli/dist/health.js';

test(
  'installing an npm agent whose global folder is off PATH links it next to npm, once',
  {
    skip: process.platform === 'win32',
  },
  async (t) => {
    const root = await mkdtemp(join(tmpdir(), 'tm-health-'));
    const npmDir = join(root, 'npm-bin');
    const prefix = join(root, 'node');
    const log = join(root, 'npm.log');
    await mkdir(npmDir);
    await writeFile(
      join(npmDir, 'npm'),
      [
        '#!/bin/sh',
        `case "$1" in`,
        `  prefix) echo "${prefix}" ;;`,
        `  install) echo "$*" >> "${log}"; mkdir -p "${prefix}/bin"`,
        `    printf '#!/bin/sh\\necho "Logged in using ChatGPT"\\n' > "${prefix}/bin/codex"`,
        `    chmod +x "${prefix}/bin/codex" ;;`,
        'esac',
      ].join('\n'),
    );
    await chmod(join(npmDir, 'npm'), 0o755);
    const path = process.env.PATH;
    process.env.PATH = [npmDir, '/usr/bin', '/bin'].join(':');
    t.after(async () => {
      process.env.PATH = path;
      await rm(root, { recursive: true, force: true });
    });

    const before = await defaultHealthProbes.agent('codex');
    assert.deepEqual(before, { state: 'missing', detail: 'The codex command is not installed' });

    const signal = new AbortController().signal;
    await defaultHealthProbes.install!('codex', signal);
    assert.equal(await readlink(join(npmDir, 'codex')), join(prefix, 'bin', 'codex'));
    assert.equal((await defaultHealthProbes.agent('codex')).state, 'ok');

    await rm(join(npmDir, 'codex'));
    assert.deepEqual(await defaultHealthProbes.agent('codex'), {
      state: 'missing',
      detail: `The codex command is installed in ${join(prefix, 'bin')}, which is not on PATH`,
    });
    await defaultHealthProbes.install!('codex', signal);
    assert.equal((await defaultHealthProbes.agent('codex')).state, 'ok');
    assert.equal(
      (await readFile(log, 'utf8')).trim(),
      'install -g @openai/codex',
      'an installed package is linked, not installed again',
    );
  },
);

test('Pi and CodeBuddy health checks report whether local SDK credentials are present', async (t) => {
  const root = await mkdtemp(join(tmpdir(), 'tm-health-sdk-'));
  const piDir = join(root, 'pi');
  const cbHome = join(root, 'cb-home');
  await mkdir(piDir, { recursive: true });
  await mkdir(cbHome, { recursive: true });
  const saved = { ...process.env };
  for (const key of Object.keys(process.env))
    if (
      /API_KEY|TOKEN|SECRET|CREDENTIALS|OPENAI|ANTHROPIC|GEMINI|XAI|MINIMAX|ZAI|GROQ|MISTRAL|OPENROUTER|COPILOT|DEEPSEEK|MOONSHOT|QWEN|VOLCENGINE|SILICONFLOW|FIREWORKS|TOGETHER|PERPLEXITY|COHERE|CEREBRAS|SAMBANOVA|BEDROCK|VERTEX|AZURE|CLOUDFLARE|CODEBUDDY|ACC_PRODUCT_CONFIG/i.test(
        key,
      )
    )
      delete process.env[key];
  process.env.PI_CODING_AGENT_DIR = piDir;
  process.env.HOME = cbHome;
  process.env.USERPROFILE = cbHome;
  process.env.CODEBUDDY_CONFIG_DIR = join(cbHome, '.codebuddy');
  t.after(async () => {
    for (const key of Object.keys(process.env)) if (!(key in saved)) delete process.env[key];
    Object.assign(process.env, saved);
    await rm(root, { recursive: true, force: true, maxRetries: 10, retryDelay: 100 });
  });

  assert.deepEqual(await defaultHealthProbes.agent('pi'), {
    state: 'down',
    detail: 'Not logged in; run pi and /login',
  });
  await writeFile(
    join(piDir, 'auth.json'),
    JSON.stringify({ anthropic: { type: 'api_key', key: 'sk-ant-test' } }),
  );
  const piOk = await defaultHealthProbes.agent('pi');
  assert.equal(piOk.state, 'ok');
  assert.match(piOk.detail, /^Logged in; lists \d+ models$/);

  assert.deepEqual(await defaultHealthProbes.agent('codebuddy'), {
    state: 'down',
    detail: 'Not logged in; run codebuddy and /login',
  });
  process.env.CODEBUDDY_API_KEY = 'cb-test-key-12345678';
  const cbOk = await defaultHealthProbes.agent('codebuddy');
  assert.equal(cbOk.state, 'ok');
  assert.match(cbOk.detail, /^Logged in; lists \d+ models$/);
});
