import assert from 'node:assert/strict';
import { chmod, mkdir, mkdtemp, readFile, readlink, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import test from 'node:test';
import {
  clearAgentModelCache,
  defaultHealthProbes,
  listOwnModels,
} from '../packages/cli/dist/health.js';
import {
  parseClaudeLocalConfig,
  parseCliHelpEfforts,
  parseCodexLocalConfig,
} from '../packages/cli/dist/harness-probe.js';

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
    assert.deepEqual(before, {
      state: 'missing',
      runtime: 'missing',
      authSource: 'none',
      detail: 'The codex command is not installed',
    });

    const signal = new AbortController().signal;
    await defaultHealthProbes.install!('codex', signal);
    assert.equal(await readlink(join(npmDir, 'codex')), join(prefix, 'bin', 'codex'));
    assert.equal((await defaultHealthProbes.agent('codex')).state, 'ok');

    await rm(join(npmDir, 'codex'));
    assert.deepEqual(await defaultHealthProbes.agent('codex'), {
      state: 'missing',
      runtime: 'missing',
      authSource: 'none',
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
    runtime: 'ready',
    authSource: 'none',
    probeSource: 'pi SDK',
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
    runtime: 'ready',
    authSource: 'none',
    probeSource: 'codebuddy SDK',
    detail: 'Not logged in; run codebuddy and /login',
  });
  process.env.CODEBUDDY_API_KEY = 'cb-test-key-12345678';
  const cbOk = await defaultHealthProbes.agent('codebuddy');
  assert.equal(cbOk.state, 'ok');
  assert.match(cbOk.detail, /^Logged in; lists \d+ models$/);
});

test('Codex local config probe detects custom providers, catalog models and efforts without official login', async (t) => {
  const root = await mkdtemp(join(tmpdir(), 'tm-health-codex-'));
  const binDir = join(root, 'bin');
  const codexHome = join(root, 'codex-home');
  await mkdir(binDir, { recursive: true });
  await mkdir(codexHome, { recursive: true });
  await writeFile(
    join(binDir, 'codex'),
    ['#!/bin/sh', 'echo "Not logged in"', 'exit 1'].join('\n'),
  );
  await chmod(join(binDir, 'codex'), 0o755);
  const catalogPath = join(codexHome, 'catalog.json');
  await writeFile(
    catalogPath,
    JSON.stringify({
      models: [
        {
          slug: 'gpt-5.4',
          display_name: 'GPT-5.4',
          default_reasoning_level: 'high',
          supported_reasoning_levels: ['low', 'medium', 'high', 'xhigh'],
        },
      ],
    }),
  );
  await writeFile(
    join(codexHome, 'config.toml'),
    [
      'model = "gpt-5.4"',
      'model_reasoning_effort = "xhigh"',
      'model_provider = "team"',
      `model_catalog_json = "${catalogPath}"`,
      '',
      '[model_providers.team]',
      'name = "Team Gateway"',
      'base_url = "https://gateway.example/v1"',
      'env_key = "TEAM_CODEX_KEY"',
      'requires_openai_auth = false',
    ].join('\n'),
  );

  const saved = { ...process.env };
  process.env.PATH = [binDir, '/usr/bin', '/bin'].join(':');
  process.env.CODEX_HOME = codexHome;
  delete process.env.TEAM_CODEX_KEY;
  delete process.env.OPENAI_API_KEY;
  clearAgentModelCache('codex');
  t.after(async () => {
    clearAgentModelCache('codex');
    for (const key of Object.keys(process.env)) if (!(key in saved)) delete process.env[key];
    Object.assign(process.env, saved);
    await rm(root, { recursive: true, force: true });
  });

  const missingKey = await defaultHealthProbes.agent('codex');
  assert.equal(missingKey.state, 'down');
  assert.equal(missingKey.runtime, 'ready');
  assert.match(missingKey.detail, /TEAM_CODEX_KEY/);

  process.env.TEAM_CODEX_KEY = 'sk-team-secret';
  const ready = await defaultHealthProbes.agent('codex');
  assert.equal(ready.state, 'ok');
  assert.equal(ready.runtime, 'ready');
  assert.equal(ready.authSource, 'local-config');
  assert.equal(ready.probeSource, '~/.codex/config.toml');
  assert.equal(ready.defaultModel, 'gpt-5.4');

  const listed = await listOwnModels('codex', AbortSignal.timeout(5_000), { refresh: true });
  assert.ok(!Array.isArray(listed));
  assert.equal(listed.defaultModel, 'gpt-5.4');
  assert.equal(listed.models[0]?.id, 'gpt-5.4');
  assert.deepEqual(listed.models[0]?.supportedEfforts, ['low', 'medium', 'high', 'xhigh']);
  assert.equal(listed.models[0]?.defaultEffort, 'high');

  if (process.platform !== 'win32') {
    const originalPlatform = process.platform;
    await rm(join(binDir, 'codex'));
    await writeFile(join(binDir, 'codex.cmd'), '@echo off\r\nexit /b 1\r\n', { mode: 0o755 });
    process.env.PATHEXT = '.EXE;.CMD';
    Object.defineProperty(process, 'platform', { value: 'win32', configurable: true });
    try {
      const winProbe = await defaultHealthProbes.agent('codex');
      assert.equal(winProbe.state, 'ok');
    } finally {
      Object.defineProperty(process, 'platform', { value: originalPlatform, configurable: true });
    }
  }
});

test('Claude local config probe recognizes settings.json custom endpoints and bundled SDK readiness', async (t) => {
  const root = await mkdtemp(join(tmpdir(), 'tm-health-claude-'));
  const binDir = join(root, 'empty-bin');
  const claudeDir = join(root, 'claude-home');
  await mkdir(binDir, { recursive: true });
  await mkdir(claudeDir, { recursive: true });
  const saved = { ...process.env };
  for (const key of Object.keys(process.env))
    if (/^ANTHROPIC_|^CLAUDE_CODE_/i.test(key)) delete process.env[key];
  process.env.PATH = [binDir, '/usr/bin', '/bin'].join(':');
  process.env.CLAUDE_CONFIG_DIR = claudeDir;
  t.after(async () => {
    for (const key of Object.keys(process.env)) if (!(key in saved)) delete process.env[key];
    Object.assign(process.env, saved);
    await rm(root, { recursive: true, force: true });
  });

  // Without claude CLI or credentials, Claude reports missing locally while its bundled SDK stays ready for providers.
  const sdkOnly = await defaultHealthProbes.agent('claude');
  assert.equal(sdkOnly.state, 'missing');
  assert.equal(sdkOnly.runtime, 'ready');

  // With ~/.claude/settings.json configured, Claude reports local-config ready even without CLI.
  await writeFile(
    join(claudeDir, 'settings.json'),
    JSON.stringify({
      model: 'claude-sonnet-4-6',
      effortLevel: 'high',
      env: {
        ANTHROPIC_BASE_URL: 'https://gateway.example',
        ANTHROPIC_AUTH_TOKEN: 'tok-local',
      },
    }),
  );
  const localReady = await defaultHealthProbes.agent('claude');
  assert.equal(localReady.state, 'ok');
  assert.equal(localReady.runtime, 'ready');
  assert.equal(localReady.authSource, 'local-config');
  assert.equal(localReady.defaultModel, 'claude-sonnet-4-6');

  const parsedClaude = parseClaudeLocalConfig(
    JSON.stringify({ model: 'opus', availableModels: ['sonnet'] }),
    '--effort <level> (low, medium, high, max)',
    {},
  );
  assert.deepEqual(parsedClaude.defaultEfforts, ['low', 'medium', 'high', 'max']);
  assert.equal(parsedClaude.defaultModel, 'opus');

  assert.deepEqual(parseCliHelpEfforts('--effort (none|low|xhigh)', ['low']), [
    'none',
    'low',
    'xhigh',
  ]);
  const parsedClaudeUpper = parseClaudeLocalConfig(
    JSON.stringify({ model: 'opus', effortLevel: 'XHIGH' }),
    null,
    {},
  );
  assert.equal(parsedClaudeUpper.defaultEffort, 'xhigh');

  const parsedCodex = parseCodexLocalConfig(
    [
      'model = "o3"',
      'model_provider = "team"',
      'model_catalog_json = "C:\\\\Users\\\\alice\\\\.codex\\\\catalog.json"',
      '[desktop]',
      'enabled-reasoning-efforts = [',
      '  "low", # inline comment',
      '  "max"',
      ']',
      '[model_providers.team] # section comment',
      'name = "Team #1"',
      'base_url = "https://gateway.example/v1"',
      '[model_providers.team.http_headers]',
      'X-Team = "alpha"',
    ].join('\n'),
    null,
  );
  assert.deepEqual(parsedCodex.defaultEfforts, ['low', 'max']);
  assert.equal(parsedCodex.catalogPath, 'C:\\Users\\alice\\.codex\\catalog.json');
  assert.equal(parsedCodex.provider?.name, 'Team #1');
  assert.equal(parsedCodex.provider?.baseUrl, 'https://gateway.example/v1');

  const typoProvider = parseCodexLocalConfig('model_provider = "typo"', null);
  assert.equal(typoProvider.provider, undefined);
});
