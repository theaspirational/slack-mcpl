import test from 'node:test';
import assert from 'node:assert/strict';
import { spawn, spawnSync } from 'node:child_process';
import { fileURLToPath } from 'node:url';
import { cliInvocation } from './cliHarness.js';
import { fakeSlackApi } from './slackApi.js';
import { toolDefinitions } from '../src/tools.js';
import { parseBackscrollLimit, startupSettings } from '../src/config.js';

const root = fileURLToPath(new URL('..', import.meta.url));

/** Start the CLI as an operator would, with tokens Slack would reject, so
 *  whatever it reports instead of an API error was checked before connecting.
 *  The test's own SLACK_* variables are left out. */
function startWith(vars: Record<string, string>, auth?: Record<string, unknown>) {
  // Preload production clients with a local auth answer. Any unexpected Web API
  // call fails rather than contacting Slack; no Socket Mode connection starts.
  const preload = auth === undefined ? [] : ['--import', 'data:text/javascript,' + encodeURIComponent(`
    import { WebClient } from ${JSON.stringify(import.meta.resolve('@slack/web-api'))};
    import { SocketModeClient } from ${JSON.stringify(import.meta.resolve('@slack/socket-mode'))};
    import { SlackMcplServer } from ${JSON.stringify(new URL('../src/server.ts', import.meta.url).href)};
    import { SlackAdapter } from ${JSON.stringify(new URL('../src/slack-adapter.ts', import.meta.url).href)};
    WebClient.prototype.apiCall = async function(method) {
      if (method !== 'auth.test') throw new Error('Unexpected API call: ' + method);
      return ${JSON.stringify(auth)};
    };
    SocketModeClient.prototype.start = async function() {};
    SlackMcplServer.prototype.serve = async function() {};
    SlackAdapter.prototype.stop = async function() {};
  `)];
  const env: Record<string, string> = {};
  for (const [key, value] of Object.entries(process.env)) {
    if (value !== undefined && !key.toUpperCase().startsWith('SLACK_') && !['NODE_DEBUG', 'NODE_DEBUG_NATIVE', 'NODE_OPTIONS'].includes(key.toUpperCase())) env[key] = value;
  }
  return spawnSync(process.execPath, ['--import', 'tsx', ...preload, 'src/index.ts', '--stdio'], {
    cwd: root,
    env: { ...env, SLACK_BOT_TOKEN: 'xoxb-0-test', SLACK_APP_TOKEN: 'xapp-0-test', ...vars },
    input: '',
    encoding: 'utf8',
    timeout: 30_000,
  });
}

/** Start the CLI with no inherited SLACK_* settings or real Slack traffic. */
function startWithHarness(vars: Record<string, string>, allowSlackStartup = false) {
  const { args, options } = cliInvocation(vars, allowSlackStartup);
  return spawnSync(process.execPath, args, { ...options, input: '', encoding: 'utf8' });
}

test('a bad switch stops startup with one line, before Slack is contacted', () => {
  const run = startWith({ SLACK_DISABLE_DMS: 'maybe' });
  assert.equal(run.status, 1);
  assert.equal(run.stderr, 'SLACK_DISABLE_DMS must be true or false, got "maybe"\n');
});

test('index refuses a bad disabled tool on one line before contacting Slack', () => {
  const run = startWith({ SLACK_DISABLED_TOOLS: 'send_message,bad\nname' });
  assert.equal(run.status, 1, run.stderr);
  assert.equal(run.stdout, '');
  assert.equal(run.stderr, `SLACK_DISABLED_TOOLS names an unknown tool: "bad\\nname"; tools are ${toolDefinitions.map(tool => tool.name).join(', ')}\n`);
});

test('startup logs that no tools are disabled by default', () => {
  const run = startWithHarness({}, true);
  assert.equal(run.status, 0, run.stderr);
  assert.match(run.stderr, /writes: anywhere; DMs: on; backscroll: 50; tools off: none\n/);
});

test('startup refuses a missing mode, missing tokens and an empty SLACK_SEND_CHANNELS, each with its own line', () => {
  const tokens = { SLACK_BOT_TOKEN: 'xoxb-0-test', SLACK_APP_TOKEN: 'xapp-0-test' };
  assert.deepEqual(startupSettings([], tokens), { refusal: 'Usage: slack-mcpl --stdio | --tcp <port>' });
  for (const missing of ['SLACK_BOT_TOKEN', 'SLACK_APP_TOKEN'] as const) {
    const rest = Object.fromEntries(Object.entries(tokens).filter(([name]) => name !== missing));
    assert.deepEqual(startupSettings(['--stdio'], rest), {
      refusal: 'SLACK_BOT_TOKEN and SLACK_APP_TOKEN environment variables are required',
    }, missing);
  }
  assert.deepEqual(startupSettings(['--stdio'], { ...tokens, SLACK_SEND_CHANNELS: ' , ' }), {
    refusal: 'SLACK_SEND_CHANNELS is set but names no conversation; unset it to allow writing anywhere',
  });
});

test('startup reads every setting from the command line and the environment', () => {
  const env = {
    SLACK_BOT_TOKEN: 'xoxb-1',
    SLACK_APP_TOKEN: 'xapp-1',
    SLACK_DM_USERS: 'U1, U2',
    SLACK_SEND_CHANNELS: 'C1,,C2',
    SLACK_DISABLE_DMS: 'yes',
    SLACK_SUBSCRIBE_MEMBER_CHANNELS: '1',
    SLACK_ACK_REACTION: ':eyes:',
    SLACK_BACKSCROLL_LIMIT: ' 7 ',
    SLACK_DISABLED_TOOLS: 'send_dm,upload_file',
  };
  assert.deepEqual(startupSettings(['--tcp', '4100'], env), {
    settings: {
      useStdio: false,
      tcpPort: 4100,
      botToken: 'xoxb-1',
      appToken: 'xapp-1',
      dmUsers: ['U1', 'U2'],
      sendChannels: ['C1', 'C2'],
      disabledTools: ['send_dm', 'upload_file'],
      disableDms: true,
      subscribeMemberChannels: true,
      ackReaction: 'eyes',
      botMessages: undefined,
      backscrollLimit: 7,
    },
  });
});

test('each bad switch is refused with one line naming it and its value', () => {
  for (const [name, raw] of [
    ['SLACK_DISABLE_DMS', 'maybe'],
    ['SLACK_DISABLE_DMS', ''],
    ['SLACK_SUBSCRIBE_MEMBER_CHANNELS', ' '],
    ['SLACK_DISABLE_DMS', '\t\n'],
  ]) {
    const started = startupSettings(['--stdio'], { SLACK_BOT_TOKEN: 'xoxb-0-test', SLACK_APP_TOKEN: 'xapp-0-test', [name]: raw });
    assert.deepEqual(started, { refusal: `${name} must be true or false, got ${JSON.stringify(raw)}` }, `${name}=${JSON.stringify(raw)}`);
  }
});

test('a SLACK_DM_USERS that names no user is refused with one line, DMs on or off, and an unset one is no whitelist', () => {
  const tokens = { SLACK_BOT_TOKEN: 'xoxb-0-test', SLACK_APP_TOKEN: 'xapp-0-test' };
  const cases: Array<Record<string, string>> = [
    { SLACK_DM_USERS: '' },
    { SLACK_DM_USERS: ' ' },
    { SLACK_DM_USERS: ',' },
    { SLACK_DM_USERS: ' , ,' },
    { SLACK_DM_USERS: '', SLACK_DISABLE_DMS: 'true' },
  ];
  for (const vars of cases) {
    assert.deepEqual(startupSettings(['--stdio'], { ...tokens, ...vars }), {
      refusal:
        'SLACK_DM_USERS is set but names no user; set it to the user IDs whose DMs it lets through, or unset it so it ' +
        'filters none (SLACK_DISABLE_DMS=true drops every DM)',
    }, JSON.stringify(vars));
  }
  const unset = startupSettings(['--stdio'], tokens);
  assert.ok('settings' in unset, JSON.stringify(unset));
  assert.equal(unset.settings.dmUsers, undefined);
});

test('invalid bot policy stops startup with one line before connecting', () => {
  const run = startWith({ SLACK_BOT_MESSAGES: 'true' });
  assert.equal(run.status, 1);
  assert.equal(run.stdout, '');
  assert.equal(run.stderr, 'SLACK_BOT_MESSAGES must be all or a comma-separated list of bot/user IDs; invalid entry 1: expected a bot/user ID; use uppercase B/U/W-prefixed IDs (for example B123 or U456), or unset it to restore the legacy bot-event filter\n');
});

test('missing bot self identity gives an actionable one-line startup refusal', () => {
  for (const auth of [{ ok: true, user_id: 'UBOT' }, { ok: true, bot_id: 'BSELF' }]) {
    const run = startWith({ SLACK_BOT_MESSAGES: 'all' }, auth);
    assert.equal(run.status, 1);
    assert.equal(run.stdout, '');
    assert.match(run.stderr, /auth\.test.*bot_id.*user_id/);
    assert.match(run.stderr, /unset SLACK_BOT_MESSAGES/);
    assert.ok(!run.stderr.includes('Fatal error'));
    assert.match(run.stderr, /^[^\n]+\n$/, 'exactly one line');
  }
});

test('startup policy log preserves unset output and reports opted-in policies', () => {
  for (const [vars, expected] of [
    [{}, 'DMs: on'],
    [{ SLACK_BOT_MESSAGES: 'all' }, 'bot messages: all'],
    [{ SLACK_BOT_MESSAGES: 'B1,U2' }, 'bot messages: only B1, U2'],
  ] as const) {
    const run = startWith(vars, { ok: true, user_id: 'UBOT', bot_id: 'BSELF', team: 'example' });
    assert.equal(run.status, 0, run.stderr);
    assert.ok(run.stderr.includes(expected), run.stderr);
    if (!vars.SLACK_BOT_MESSAGES) assert.ok(!run.stderr.includes('bot messages:'), run.stderr);
  }
});

test('backscroll accepts only decimal digits in range, with whitespace trimmed', () => {
  for (const [raw, expected] of [
    [undefined, 50], ['0', 0], ['7', 7], ['50', 50], ['1000', 1000],
    [' 7 ', 7], ['\t0\n', 0], ['0007', 7],
  ] as const) {
    assert.equal(parseBackscrollLimit(raw), expected);
    const started = startupSettings(['--stdio'], {
      SLACK_BOT_TOKEN: 'xoxb-test', SLACK_APP_TOKEN: 'xapp-test', SLACK_BACKSCROLL_LIMIT: raw,
    });
    assert.ok('settings' in started);
    assert.equal(started.settings.backscrollLimit, expected);
  }
});

test('invalid backscroll values refuse startup rather than guessing', () => {
  for (const raw of [
    '', ' ', '\t\n', '-1', '-0', '+7', '1001', '2000', '9'.repeat(400),
    'off', 'false', 'no', 'none', 'abc', '0junk', '7junk', '0.5', '1.5',
    '0x32', '1e3', 'NaN', 'Infinity', '1 0', '1\n0', '７',
  ]) {
    const message = `SLACK_BACKSCROLL_LIMIT must be an integer from 0 to 1000 (0 turns automatic backscroll off), got ${JSON.stringify(raw)}`;
    assert.throws(() => parseBackscrollLimit(raw), { message });
    assert.deepEqual(startupSettings(['--stdio'], {
      SLACK_BOT_TOKEN: 'xoxb-test', SLACK_APP_TOKEN: 'xapp-test', SLACK_BACKSCROLL_LIMIT: raw,
    }), { refusal: message });
    assert.equal(message.split('\n').length, 1);
  }
});

test('bad backscroll stops the CLI with one line before connecting to Slack', () => {
  for (const raw of ['off', '', '\t\n']) {
    const run = startWith({ SLACK_BACKSCROLL_LIMIT: raw });
    assert.equal(run.status, 1);
    assert.equal(run.stdout, '');
    assert.equal(run.stderr, `SLACK_BACKSCROLL_LIMIT must be an integer from 0 to 1000 (0 turns automatic backscroll off), got ${JSON.stringify(raw)}\n`);
  }
});

test('empty disabled-tools restrictions fail before contacting Slack', () => {
  for (const raw of ['', ' , \t, ']) {
    const run = startWith({ SLACK_DISABLED_TOOLS: raw });
    assert.equal(run.status, 1);
    assert.equal(run.stdout, '');
    assert.equal(run.stderr, `SLACK_DISABLED_TOOLS is set but names no tool: ${JSON.stringify(raw)}; unset it to keep every tool; tools are ${toolDefinitions.map(tool => tool.name).join(', ')}\n`);
  }
});

test('SLACK_API_URL off loopback stops startup on one line naming the variable, before Slack is contacted', () => {
  const run = startWith({ SLACK_API_URL: 'https://slack.example/api/' });
  assert.equal(run.status, 1, run.stderr);
  assert.equal(run.stdout, '');
  assert.match(run.stderr, /^SLACK_API_URL must name a loopback host; [^\n]*\n$/);
  assert.doesNotMatch(run.stderr, /slack\.example/);
});

test("SLACK_API_URL reaches the real CLI's clients: auth.test and Socket Mode's apps.connections.open go to the local endpoint", { timeout: 60_000 }, async (t) => {
  // No SDK patches: the entry point, connectSlack and Socket Mode run as an
  // operator's would. The endpoint refuses Socket Mode's connection, which
  // ends startup, so the process exits once both clients have called it.
  const api = await fakeSlackApi();
  t.after(() => api.close());
  api.answerFor('auth.test', { body: { ok: true, user_id: 'UBOT', team: 'acme' } });
  api.answerFor('apps.connections.open', { body: { ok: false, error: 'invalid_auth' } });
  const env: Record<string, string> = {};
  for (const [key, value] of Object.entries(process.env)) {
    if (value !== undefined && !key.toUpperCase().startsWith('SLACK_') && !['NODE_DEBUG', 'NODE_DEBUG_NATIVE', 'NODE_OPTIONS'].includes(key.toUpperCase())) env[key] = value;
  }
  // Given without its trailing slash, which startup adds.
  const child = spawn(process.execPath, ['--import', 'tsx', 'src/index.ts', '--stdio'], {
    cwd: root,
    env: { ...env, SLACK_BOT_TOKEN: 'xoxb-0-test', SLACK_APP_TOKEN: 'xapp-0-test', SLACK_API_URL: api.url.replace(/\/$/, '') },
    stdio: ['ignore', 'pipe', 'pipe'],
    signal: t.signal,
  });
  t.after(() => child.kill('SIGKILL'));
  let stdout = '';
  let stderr = '';
  child.on('error', (err) => { stderr += `\n${String(err)}`; });
  child.stdout.setEncoding('utf8').on('data', (chunk: string) => { stdout += chunk; });
  child.stderr.setEncoding('utf8').on('data', (chunk: string) => { stderr += chunk; });
  const code = await new Promise((resolve) => child.on('close', resolve));
  assert.equal(code, 1, stderr);
  assert.equal(stdout, '');
  assert.deepEqual(api.calls.filter((m) => m === 'auth.test' || m === 'apps.connections.open'), ['auth.test', 'apps.connections.open']);
  assert.ok(stderr.split('\n').includes(`[slack-mcpl] Slack Web API: ${api.url} (SLACK_API_URL test seam, not Slack)`), stderr);
});

test('SLACK_API_URL spellings URL parsing would repair stop startup before any Slack client calls the endpoint', { timeout: 120_000 }, async (t) => {
  // A live local endpoint, so a value that slipped through would show up as a call.
  const api = await fakeSlackApi();
  t.after(() => api.close());
  api.answerFor('auth.test', { body: { ok: true, user_id: 'UBOT', team: 'acme' } });
  api.answerFor('apps.connections.open', { body: { ok: false, error: 'invalid_auth' } });
  const { host, pathname } = new URL(api.url);
  const env: Record<string, string> = {};
  for (const [key, value] of Object.entries(process.env)) {
    if (value !== undefined && !key.toUpperCase().startsWith('SLACK_') && !['NODE_DEBUG', 'NODE_DEBUG_NATIVE', 'NODE_OPTIONS'].includes(key.toUpperCase())) env[key] = value;
  }
  for (const [raw, why] of [
    [`http://@${host}${pathname}`, /must not carry credentials/],
    [`http:///${host}${pathname}`, /must be written plainly/],
    [`http:\\\\${host}${pathname}`, /must be written plainly/],
    [`http://${host}/\t${pathname.slice(1)}`, /must be written plainly/],
  ] as const) {
    const child = spawn(process.execPath, ['--import', 'tsx', 'src/index.ts', '--stdio'], {
      cwd: root,
      env: { ...env, SLACK_BOT_TOKEN: 'xoxb-0-test', SLACK_APP_TOKEN: 'xapp-0-test', SLACK_API_URL: raw },
      stdio: ['ignore', 'pipe', 'pipe'],
      signal: t.signal,
    });
    t.after(() => child.kill('SIGKILL'));
    let stdout = '';
    let stderr = '';
    child.on('error', (err) => { stderr += `\n${String(err)}`; });
    child.stdout.setEncoding('utf8').on('data', (chunk: string) => { stdout += chunk; });
    child.stderr.setEncoding('utf8').on('data', (chunk: string) => { stderr += chunk; });
    const code = await new Promise((resolve) => child.on('close', resolve));
    assert.equal(code, 1, `${JSON.stringify(raw)}: ${stderr}`);
    assert.equal(stdout, '', raw);
    assert.match(stderr, /^SLACK_API_URL [^\n]*\n$/, raw);
    assert.match(stderr, why, raw);
    assert.equal(stderr.includes(host), false, raw);
  }
  assert.deepEqual(api.calls, []);
});
