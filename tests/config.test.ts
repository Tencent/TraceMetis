import assert from 'node:assert/strict';
import { execFile } from 'node:child_process';
import { mkdir, mkdtemp, readFile, rm, stat, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { delimiter, dirname, join } from 'node:path';
import { test, type TestContext } from 'node:test';
import { fileURLToPath } from 'node:url';

const cli = fileURLToPath(new URL('../packages/cli/dist/bin.js', import.meta.url));

async function sandbox(t: TestContext) {
  const dir = await mkdtemp(join(tmpdir(), 'tracemetis-config-'));
  t.after(() => rm(dir, { recursive: true, force: true }));
  const file = join(dir, '.tracemetis', 'config.json');
  const env = {
    ...process.env,
    HOME: dir,
    TRACEMETIS_WORK_DIR: join(dir, 'work'),
  };
  function run(args: string[], input?: string) {
    return new Promise<{ code: number; stdout: string; stderr: string }>((resolve, reject) => {
      const proc = execFile(process.execPath, [cli, ...args], { env }, (err, stdout, stderr) => {
        if (err && typeof err.code !== 'number') {
          reject(err);
          return;
        }
        resolve({ code: typeof err?.code === 'number' ? err.code : 0, stdout, stderr });
      });
      proc.stdin!.end(input);
    });
  }
  const config = (...args: string[]) => run(['config', ...args]);
  return { dir, file, config, run };
}

test('config reads and writes across processes, masks listed secrets and replaces credentials', async (t) => {
  const { config, run, file } = await sandbox(t);
  assert.equal((await config('--list')).stdout, '');
  await assert.rejects(stat(file), { code: 'ENOENT' });
  assert.equal((await config('prefill', 'settings')).code, 0);
  assert.equal((await config('prefill')).stdout, 'settings\n');
  assert.equal((await config('unset', 'prefill')).code, 0);
  assert.equal((await config('language', 'zh')).code, 0);
  assert.equal((await config('language')).stdout, 'zh\n');
  assert.equal((await config('unset', 'language')).code, 0);
  assert.equal((await config('details', 'none')).code, 0);
  assert.equal((await config('details')).stdout, 'none\n');
  assert.equal(JSON.parse(await readFile(file, 'utf8')).details, 'none');
  assert.equal((await config('unset', 'details')).code, 0);
  assert.equal((await config('theme', 'dark')).code, 0);
  assert.equal((await config('theme')).stdout, 'dark\n');
  assert.equal((await config('unset', 'theme')).code, 0);
  assert.equal((await config('uiLanguage', 'zh')).code, 0);
  assert.equal((await config('uilanguage')).stdout, 'zh\n');
  assert.equal(JSON.parse(await readFile(file, 'utf8')).uiLanguage, 'zh');
  assert.equal((await config('unset', 'uiLanguage')).code, 0);
  assert.equal((await config('set', 'provider.Team.baseurl', 'https://gateway.example')).code, 0);
  assert.equal(
    (await run(['config', 'set', '--stdin', 'provider.Team.apiKey'], 'temporary-demo-key\n')).code,
    0,
  );
  assert.equal((await config('get', 'provider.Team.apiKey')).stdout, 'temporary-demo-key\n');
  const listed = (await config('list')).stdout;
  assert.match(listed, /provider.Team.apiKey=\[redacted\]/);
  assert.doesNotMatch(listed, /temporary-demo-key/);
  assert.equal((await stat(file)).mode & 0o777, 0o600);
  assert.equal((await config('provider.Team.apiKeyEnv', 'TEAM_KEY')).code, 0);
  assert.equal((await config('stage.name.provider', 'Team')).code, 0);
  assert.equal((await config('stage.name.model', 'any-name/even-unlisted')).code, 0);
  assert.equal((await config('stage.name.effort', 'low')).code, 0);
  assert.equal((await config('stage.name.effort', 'extreme')).code, 1);
  assert.equal((await config('agent.provider', 'not a name')).code, 1);
  assert.equal((await config('agent.client', 'codex')).code, 0);
  const json = JSON.parse(await readFile(file, 'utf8'));
  assert.deepEqual(json.providers.Team, {
    baseURL: 'https://gateway.example',
    apiKey: { env: 'TEAM_KEY' },
  });
  assert.equal(json.models, undefined);
  assert.deepEqual(json.stages, {
    name: { provider: 'Team', model: 'any-name/even-unlisted', effort: 'low' },
  });
  assert.deepEqual(json.agent, { client: 'codex' });
  assert.equal((await config('--get', 'provider.Team.apiKeyEnv')).stdout, 'TEAM_KEY\n');
  assert.equal((await config('--unset', 'provider.Team.apiKeyEnv')).code, 0);
  assert.equal((await config('get', 'provider.Team.apiKeyEnv')).code, 1);
  assert.equal((await config('unset', 'provider.Team.baseURL')).code, 0);
  for (const field of ['provider', 'model', 'effort'])
    assert.equal((await config('unset', `stage.name.${field}`)).code, 0);
  const after = JSON.parse(await readFile(file, 'utf8'));
  assert.equal(after.providers, undefined);
  assert.equal(after.stages, undefined);
});

test('top-level keys of a newer version are ignored when read and kept when saved', async (t) => {
  const { config, file } = await sandbox(t);
  const service = { url: 'http://127.0.0.1:8766/api/v1/tracemetis', default: true };
  await mkdir(dirname(file), { recursive: true });
  await writeFile(
    file,
    JSON.stringify({ theme: 'dark', service, future: [1, { nested: 'kept' }], engine: 'cli' }),
  );
  const listed = await config('list');
  assert.equal(listed.code, 0, listed.stderr);
  assert.equal(listed.stdout, 'theme=dark\n');
  assert.equal((await config('language', 'zh')).code, 0);
  assert.equal((await config('unset', 'theme')).code, 0);
  assert.deepEqual(JSON.parse(await readFile(file, 'utf8')), {
    language: 'zh',
    service,
    future: [1, { nested: 'kept' }],
  });
});

test('budgets are whole-number limits over the defaults', async (t) => {
  const { config, file } = await sandbox(t);
  assert.equal((await config('budget.presentation.maxInputTokens', '9000000')).code, 0);
  assert.equal((await config('budget.presentation.maxRepairRounds', '0')).code, 0);
  assert.equal((await config('budgets.goals.maxModelCalls', '60')).code, 0);
  assert.equal((await config('budget.presentation.maxModelCalls', '0')).code, 1);
  assert.equal((await config('budget.presentation.maxOutputTokens', '1.5')).code, 1);
  assert.match((await config('budget.goals.maxRepairRounds', '2')).stderr, /--rounds/);
  assert.equal((await config('budget.presentation.maxInputTokens')).stdout, '9000000\n');
  const json = JSON.parse(await readFile(file, 'utf8'));
  assert.deepEqual(json.budgets, {
    goals: { maxModelCalls: 60 },
    presentation: { maxInputTokens: 9_000_000, maxRepairRounds: 0 },
  });
  const { budgetOf, readConfig } = await import('../packages/cli/dist/config.js');
  const read = await readConfig(file);
  assert.deepEqual(budgetOf(read, 'presentation'), {
    maxModelCalls: 400,
    maxInputTokens: 9_000_000,
    maxOutputTokens: 500_000,
    maxRepairRounds: 0,
    maxCallOutputTokens: 8000,
    retryOutputTokens: 8000,
  });
  assert.deepEqual(budgetOf(read, 'goals'), {
    maxModelCalls: 60,
    maxInputTokens: 4_000_000,
    maxOutputTokens: 400_000,
  });
  assert.equal((await config('budget.presentation.maxCallOutputTokens', '16000')).code, 0);
  assert.equal(budgetOf(await readConfig(file), 'presentation').maxCallOutputTokens, 16000);
  assert.equal(
    budgetOf(await readConfig(file), 'presentation').retryOutputTokens,
    16000,
    'retry limit follows the initial limit when unset',
  );
  assert.equal((await config('budget.presentation.retryOutputTokens', '12000')).code, 1);
  assert.equal((await config('budget.presentation.retryOutputTokens', '24000')).code, 0);
  assert.equal(budgetOf(await readConfig(file), 'presentation').retryOutputTokens, 24000);
  assert.equal((await config('budget.presentation.maxCallOutputTokens', '28000')).code, 1);
  assert.equal((await config('budget.presentation.maxCallOutputTokens', '99')).code, 1);
  assert.equal((await config('budget.presentation.retryOutputTokens', '32001')).code, 1);
  assert.equal((await config('budget.goals.maxCallOutputTokens', '12000')).code, 1);
  assert.equal((await config('unset', 'budget.goals.maxModelCalls')).code, 0);
  await writeFile(file, '{"budgets":{"presentation":{"maxInputTokens":"many"}}}');
  assert.equal((await config('list')).code, 1);
  await writeFile(
    file,
    '{"budgets":{"presentation":{"maxCallOutputTokens":16000,"retryOutputTokens":12000}}}',
  );
  assert.equal((await config('list')).code, 1);
});

test('the numbers of sessions scanned and analyzed and of cards written at once are bounded whole numbers over the defaults', async (t) => {
  const { config, file } = await sandbox(t);
  const { concurrencyOf, readConfig } = await import('../packages/cli/dist/config.js');
  assert.deepEqual(concurrencyOf(await readConfig(file)), { scan: 8, analyses: 2, details: 2 });
  assert.equal((await config('concurrency.scan', '16')).code, 0);
  assert.equal((await config('concurrency.analyses', '4')).code, 0);
  assert.equal((await config('concurrency.details', '5')).code, 0);
  for (const [key, value] of [
    ['concurrency.scan', '0'],
    ['concurrency.scan', '33'],
    ['concurrency.analyses', '9'],
    ['concurrency.analyses', '1.5'],
    ['concurrency.details', '0'],
    ['concurrency.details', '9'],
    ['concurrency.everything', '2'],
  ])
    assert.equal((await config(key!, value!)).code, 1, `${key} ${value}`);
  assert.equal((await config('concurrency.analyses')).stdout, '4\n');
  assert.match((await config('list')).stdout, /^concurrency\.scan=16$/m);
  assert.deepEqual(JSON.parse(await readFile(file, 'utf8')).concurrency, {
    scan: 16,
    analyses: 4,
    details: 5,
  });
  assert.equal((await config('unset', 'concurrency.scan')).code, 0);
  assert.equal((await config('unset', 'concurrency.details')).code, 0);
  assert.deepEqual(concurrencyOf(await readConfig(file)), { scan: 8, analyses: 4, details: 2 });
  await writeFile(file, '{"concurrency":{"analyses":20}}');
  assert.equal((await config('list')).code, 1);
});

test('the scan range is days, an action threshold and agents over the defaults', async (t) => {
  const { config, file } = await sandbox(t);
  const { scanOf, readConfig } = await import('../packages/cli/dist/config.js');
  assert.deepEqual(scanOf(await readConfig(file)), {
    days: 30,
    moreActionsThan: 1,
    agents: ['claude-code', 'codex', 'cursor', 'workbuddy', 'antigravity', 'pi'],
  });
  assert.equal((await config('scan.days', '7')).code, 0);
  assert.equal((await config('scan.moreActionsThan', '0')).code, 0);
  assert.equal((await config('scan.agents', 'codex, claude-code')).code, 0);
  for (const [key, value] of [
    ['scan.days', '0'],
    ['scan.days', '3651'],
    ['scan.moreActionsThan', '-1'],
    ['scan.agents', ''],
    ['scan.agents', 'codex,vim'],
    ['scan.weeks', '2'],
  ])
    assert.equal((await config(key!, value!)).code, 1, `${key} ${value}`);
  assert.equal((await config('scan.agents')).stdout, 'claude-code,codex\n');
  assert.match((await config('list')).stdout, /^scan\.days=7$/m);
  assert.deepEqual(JSON.parse(await readFile(file, 'utf8')).scan, {
    days: 7,
    moreActionsThan: 0,
    agents: ['claude-code', 'codex'],
  });
  assert.equal((await config('unset', 'scan.agents')).code, 0);
  assert.equal(scanOf(await readConfig(file)).agents.length, 6);
  await writeFile(file, '{"scan":{"agents":["emacs"]}}');
  assert.equal((await config('list')).code, 1);
});

test('the folders a scan reads for an agent are absolute or from ~, separated as in PATH', async (t) => {
  const { config, file } = await sandbox(t);
  const { scanOf, readConfig } = await import('../packages/cli/dist/config.js');
  const folders = ['~/logs/claude', '/var/sessions'];
  assert.equal((await config('scan.sources.claude-code', folders.join(delimiter))).code, 0);
  assert.equal((await config('scan.days', '7')).code, 0);
  assert.equal((await config('scan.sources.claude-code')).stdout, folders.join(delimiter) + '\n');
  assert.match((await config('list')).stdout, /^scan\.sources\.claude-code=~\/logs\/claude/m);
  assert.deepEqual(JSON.parse(await readFile(file, 'utf8')).scan, {
    days: 7,
    sources: { 'claude-code': folders },
  });
  assert.deepEqual(scanOf(await readConfig(file)).sources, { 'claude-code': folders });
  for (const [key, value] of [
    ['scan.sources.claude-code', 'relative/logs'],
    ['scan.sources.claude-code', `/var/a${delimiter}/var/a`],
    ['scan.sources.vim', '/var/a'],
  ])
    assert.equal((await config(key!, value!)).code, 1, `${key} ${value}`);
  assert.equal((await config('unset', 'scan.sources.claude-code')).code, 0);
  assert.deepEqual(JSON.parse(await readFile(file, 'utf8')).scan, { days: 7 });
  for (const sources of ['{"emacs":["/a"]}', '{"codex":[]}', '{"codex":["a"]}', '["/a"]']) {
    await writeFile(file, `{"scan":{"sources":${sources}}}`);
    assert.equal((await config('list')).code, 1, sources);
  }
});

test('a model on an agent’s own login is not taken by a layer that picks another agent', async () => {
  const { resolveAgents } = await import('../packages/cli/dist/agents.js');
  const { emptyConfig } = await import('../packages/cli/dist/config.js');
  const config = emptyConfig();
  config.agent = { client: 'claude', model: 'opus' };
  config.providers.team = { protocol: 'litellm', baseURL: 'https://team.example', apiKey: 'k' };
  config.stages.name = { client: 'codex' };
  config.stages.present = { provider: 'team', model: 'shared' };
  let { stages } = resolveAgents(config);
  assert.deepEqual(stages.label, { client: 'claude', model: 'opus' });
  assert.deepEqual(stages.name, { client: 'codex' }, 'Codex runs its own default model');
  ({ stages } = resolveAgents(config, { default: { client: 'codex' } }));
  assert.deepEqual(stages.label, { client: 'codex' });
  assert.equal(stages.present.provider, 'team', 'a provider and its model go on with any agent');
  assert.equal(stages.present.model, 'shared');
  ({ stages } = resolveAgents(config, { default: { client: 'claude' } }));
  assert.deepEqual(stages.label, { client: 'claude', model: 'opus' }, 'the same agent keeps it');
  ({ stages } = resolveAgents(config, {
    default: { client: 'codex' },
    label: { client: 'claude' },
  }));
  assert.deepEqual(stages.label, { client: 'claude' }, 'a layer in between picked another agent');
  ({ stages } = resolveAgents(config, { default: { client: 'codex', model: 'gpt-5' } }));
  assert.deepEqual(stages.label, { client: 'codex', model: 'gpt-5' });
});

test('failed, interrupted and competing edits preserve the config and do not print its secrets', async (t) => {
  const { file, config } = await sandbox(t);
  await mkdir(dirname(file));
  await writeFile(file, '{"apiKey":"hidden-value",');
  const bad = await config('prefill', 'settings');
  assert.equal(bad.code, 1);
  assert.doesNotMatch(bad.stderr, /hidden-value/);
  assert.equal(await readFile(file, 'utf8'), '{"apiKey":"hidden-value",');
  await writeFile(file, '{}\n');
  await writeFile(file + '.lock', 'pending-owner');
  assert.equal((await config('set', 'prefill', 'settings')).code, 1);
  assert.equal(await readFile(file + '.lock', 'utf8'), 'pending-owner');
  await rm(file + '.lock');
  assert.equal(
    (await config('provider.a.baseurl', 'https://user:hidden-value@example.org')).code,
    1,
  );
  assert.equal((await config('engine', 'cli')).code, 1, 'the engine is a flag of analyze-goals');
  assert.equal((await config('model.fast.model', 'x')).code, 1);
  assert.equal((await config('prefill', 'sometimes')).code, 1);
  assert.equal((await config('language', 'fr')).code, 1);
  assert.equal((await config('details', 'some')).code, 1);
  assert.equal((await config('theme', 'sepia')).code, 1);
  assert.equal((await config('uiLanguage', 'fr')).code, 1);
  assert.equal(await readFile(file, 'utf8'), '{}\n');
  await assert.rejects(stat(file + '.lock'), { code: 'ENOENT' });
});

test('analyze-goals resolves saved models per stage, resumes after key rotation and honors stage flags', async (t) => {
  const { dir, file, config, run } = await sandbox(t);
  const runDir = join(dir, 'run');
  const out = join(dir, 'session.goals.json');
  const trace = join(dir, 'trace.jsonl');
  await writeFile(trace, '');
  const args = ['analyze-goals', 'claude-code', trace, '--out', out, '--run-dir', runDir];
  await mkdir(dirname(file));
  await writeFile(
    file,
    JSON.stringify({
      engine: 'anyagent',
      review_model: 'fixture-reviewer',
      agent: { provider: 'test', model: 'fixture-labeler' },
      providers: {
        test: { protocol: 'litellm', baseURL: 'https://gateway.example', apiKey: 'test-key-one' },
      },
    }),
  );
  assert.equal((await run(args)).code, 0);
  const manifestPath = join(runDir, 'manifest.json');
  const manifest = JSON.parse(await readFile(manifestPath, 'utf8'));
  assert.equal(manifest.agents.label.provider, 'test');
  assert.equal(manifest.agents.label.service, 'test');
  assert.equal(manifest.agents.name.model, 'fixture-labeler');
  assert.ok(!JSON.stringify(manifest).includes('test-key-one'));
  const analyze = (...extra: string[]) => run([...args, '--resume', ...extra]);
  assert.equal((await analyze()).code, 0);

  assert.equal((await config('provider.test.apiKey', 'test-key-two')).code, 0);
  assert.equal((await analyze()).code, 0, 'a rotated key does not change the run');
  assert.equal((await config('stage.label.model', 'on-its-own-login')).code, 0);
  assert.match((await analyze()).stderr, /do not match manifest/);
  assert.equal(
    (await analyze('--label-provider', 'test', '--label-model', 'fixture-labeler')).code,
    0,
    'flags beat saved stages',
  );
  assert.equal((await config('unset', 'stage.label.model')).code, 0);
  assert.match((await analyze('--name-model', 'different')).stderr, /do not match manifest/);
  assert.equal((await config('provider.test.baseURL', 'https://changed.example')).code, 0);
  assert.match((await analyze()).stderr, /do not match manifest/);
  await writeFile(manifestPath, JSON.stringify({ ...manifest, version: 5 }));
  assert.match((await analyze()).stderr, /made before manifest version 6 cannot be resumed/);
  const status = JSON.parse(await readFile(out.slice(0, -5) + '.state.json', 'utf8'));
  assert.equal(status.finished, true, 'a one-shot run treats the log as complete');
  assert.equal(status.actions, 0);
});
