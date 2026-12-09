import test from 'node:test';
import assert from 'node:assert/strict';
import { toolDefinitions } from '../src/tools.js';
import { booleanFlag, parseSlackApiUrl, startupSettings } from '../src/config.js';
import { parseAccessPolicy } from '../src/access-policy.js';

test('bot message policy defaults off and accepts all or bot/user IDs', () => {
  const env = { SLACK_BOT_TOKEN: 'xoxb-test', SLACK_APP_TOKEN: 'xapp-test' };
  for (const [raw, expected] of [[undefined, undefined], [' all ', 'all'], ['B1, U2,W3', ['B1', 'U2', 'W3']]] as const) {
    const started = startupSettings(['--stdio'], { ...env, SLACK_BOT_MESSAGES: raw });
    assert.ok('settings' in started);
    assert.deepEqual(started.settings.botMessages, expected);
  }
  for (const raw of ['', ' ', 'true', 'false', 'ALL', 'B1,,U2', 'all,B1', 'C1', 'name']) {
    const started = startupSettings(['--stdio'], { ...env, SLACK_BOT_MESSAGES: raw });
    assert.ok('refusal' in started, raw);
    assert.match(started.refusal, /SLACK_BOT_MESSAGES must be all or a comma-separated list of bot\/user IDs/);
  }
});

test('operator switches default off only when absent and accept explicit yes/no values', () => {
  assert.equal(booleanFlag('SWITCH', undefined), false);
  for (const raw of ['true', '1', 'yes', ' TRUE ', ' Yes ']) {
    assert.equal(booleanFlag('SWITCH', raw), true, raw);
  }
  for (const raw of ['false', '0', 'no', ' FALSE ', ' No ']) {
    assert.equal(booleanFlag('SWITCH', raw), false, raw);
  }
});

test('operator switches refuse present empty, whitespace, and unrecognized values', () => {
  for (const name of ['SLACK_DISABLE_DMS', 'SLACK_SUBSCRIBE_MEMBER_CHANNELS']) {
    for (const raw of ['', '   ', '\t\n', 'maybe', 'enabled', '2']) {
      assert.throws(() => booleanFlag(name, raw), {
        message: `${name} must be true or false, got ${JSON.stringify(raw)}`,
      });
    }
  }
});

test('bot policy refusal identifies the invalid entry and its position safely', () => {
  const result = startupSettings(['--stdio'], {
    SLACK_BOT_TOKEN: 'xoxb-test', SLACK_APP_TOKEN: 'xapp-test',
    SLACK_BOT_MESSAGES: 'B123,U456,wrong\nentry,B789',
  });
  assert.ok('refusal' in result);
  assert.ok(result.refusal.includes('entry 3'));
  assert.match(result.refusal, /entry 3: expected a bot\/user ID/);
  assert.ok(!result.refusal.includes('wrong'));
  assert.match(result.refusal, /uppercase B\/U\/W-prefixed IDs \(for example B123 or U456\)/);
  assert.equal(result.refusal.split('\n').length, 1);
});

test('bot policy refusal never echoes supplied credentials or control characters', () => {
  for (const value of ['xoxb-FAKE-SECRET', 'xapp-FAKE-SECRET', 'bad\nvalue', '']) {
    const result = startupSettings(['--stdio'], {
      SLACK_BOT_TOKEN: 'fake', SLACK_APP_TOKEN: 'fake', SLACK_BOT_MESSAGES: `B1,${value}`,
    });
    assert.ok('refusal' in result);
    assert.ok(result.refusal.includes(`invalid entry 2: ${value ? 'expected a bot/user ID' : 'empty entry'};`));
    if (value) assert.ok(!result.refusal.includes(value));
    assert.equal(result.refusal.split('\n').length, 1);
  }
});

// The startup parser is the same strict snapshot used by embedded callers.
const fallbackPolicy = { readJoinedChannels: true, writeChannels: ['C1'], dmUsers: [], historyMembershipFallbackChannels: ['C1'] };
const startupPolicy = (policy: unknown) => startupSettings(['--stdio'], {
  SLACK_BOT_TOKEN: 'synthetic', SLACK_APP_TOKEN: 'synthetic', SLACK_ACCESS_POLICY: JSON.stringify(policy),
});
test('history fallback uses strict startup policy parsing and immutable snapshots', () => {
  const config = structuredClone(fallbackPolicy);
  const parsed = parseAccessPolicy(config);
  config.historyMembershipFallbackChannels.push('C2');
  assert.deepEqual(parsed.historyMembershipFallbackChannels, ['C1']);
  assert.ok(Object.isFrozen(parsed.historyMembershipFallbackChannels));
  const start = startupPolicy(fallbackPolicy);
  assert.ok('settings' in start);
  assert.deepEqual(start.settings.accessPolicy, fallbackPolicy);
  const absent = parseAccessPolicy({ readJoinedChannels: true, writeChannels: [], dmUsers: [] });
  assert.equal(Object.hasOwn(absent, 'historyMembershipFallbackChannels'), false);
});
test('history fallback refuses malformed, non-C-prefixed, unpinned and overlapping group DM entries', () => {
  for (const value of [null, undefined, false, 'C1', ['C2'], ['G1'], ['D1'], ['c1'], [1], Array(1)]) {
    assert.throws(() => parseAccessPolicy({ ...fallbackPolicy, historyMembershipFallbackChannels: value }));
  }
  for (const policy of [
    { ...fallbackPolicy, groupDms: ['C1'] },
    { ...fallbackPolicy, writeChannels: ['G1'], groupDms: ['G1'], historyMembershipFallbackChannels: ['G1'] },
    { ...fallbackPolicy, readJoinedChannels: false },
  ]) {
    assert.throws(() => parseAccessPolicy(policy));
    const start = startupPolicy(policy);
    assert.ok('refusal' in start);
    assert.match(start.refusal, /SLACK_ACCESS_POLICY/);
  }
  assert.doesNotThrow(() => parseAccessPolicy({ ...fallbackPolicy, groupDms: ['G1'] }));
});

test('group DM IDs are validated before an impossible cross-prefix overlap', () => {
  assert.throws(() => parseAccessPolicy({ ...fallbackPolicy, groupDms: ['C1'] }), /groupDms\[0\]/);
  assert.throws(() => parseAccessPolicy({ ...fallbackPolicy, groupDms: ['COTHER'] }), /Invalid Slack access policy/);
});


test('fallback policy rejects inherited optional fallback entries', () => {
  const config = Object.assign(Object.create({ historyMembershipFallbackChannels: ['C1'] }), {
    readJoinedChannels: true, writeChannels: ['C1'], dmUsers: [],
  });
  assert.throws(() => parseAccessPolicy(config), /own property/);
});

test('startup fallback diagnostics name the safe field without echoing its value', () => {
  // Main's refusal names the field and what it must be, never the value.
  for (const [value, reason] of [[['G1'], 'historyMembershipFallbackChannels[0] must be an uppercase ID matching /^C[A-Z0-9]+$/'],
    [['C2'], 'historyMembershipFallbackChannels must name pinned public write channels']] as const) {
    assert.deepEqual(startupPolicy({ ...fallbackPolicy, historyMembershipFallbackChannels: value }), {
      refusal: `SLACK_ACCESS_POLICY is invalid: ${reason}; value omitted`,
    });
  }
});

const tokens = { SLACK_BOT_TOKEN: 'xoxb-test', SLACK_APP_TOKEN: 'xapp-test' };

test('disabled tools parse exact comma-separated names, with empty entries ignored', () => {
  for (const [raw, expected] of [
    [undefined, []],
    [' send_message, ,fetch_history,send_message ', ['send_message', 'fetch_history']],
    [toolDefinitions.map(t => t.name).join(','), toolDefinitions.map(t => t.name)],
  ] as const) {
    const result = startupSettings(['--stdio'], { ...tokens, SLACK_DISABLED_TOOLS: raw });
    assert.ok('settings' in result);
    assert.deepEqual(result.settings.disabledTools, expected);
  }
});

test('unknown disabled tool names return a clean refusal naming the bad value', () => {
  for (const bad of ['slack:send_message', 'slack__send_message', 'misspelled', 'SEND_MESSAGE', '*', 'fetch_history fetch_thread', 'bad\nname']) {
    assert.deepEqual(startupSettings(['--stdio'], { ...tokens, SLACK_DISABLED_TOOLS: `send_message,${bad}` }), {
      refusal: `SLACK_DISABLED_TOOLS names an unknown tool: ${JSON.stringify(bad)}; tools are ${toolDefinitions.map(tool => tool.name).join(', ')}`,
    });
  }
});

test('a present disabled-tools value must name at least one tool', () => {
  for (const raw of ['', ' , \t, ']) {
    assert.deepEqual(startupSettings(['--stdio'], { ...tokens, SLACK_DISABLED_TOOLS: raw }), {
      refusal: `SLACK_DISABLED_TOOLS is set but names no tool: ${JSON.stringify(raw)}; unset it to keep every tool; tools are ${toolDefinitions.map(tool => tool.name).join(', ')}`,
    });
  }
});

test('SLACK_API_URL is absent unless set, and takes a loopback http(s) URL, with a trailing slash added', () => {
  const env = { SLACK_BOT_TOKEN: 'xoxb-test', SLACK_APP_TOKEN: 'xapp-test' };
  const unset = startupSettings(['--stdio'], env);
  assert.ok('settings' in unset);
  assert.equal('slackApiUrl' in unset.settings, false);
  for (const [raw, expected] of [
    ['http://127.0.0.1:8080/api/', 'http://127.0.0.1:8080/api/'],
    ['http://127.0.0.1:8080/api', 'http://127.0.0.1:8080/api/'],
    ['http://127.0.0.1:8080', 'http://127.0.0.1:8080/'],
    [' https://localhost/slack/api ', 'https://localhost/slack/api/'],
    ['http://LOCALHOST:9/', 'http://localhost:9/'],
    ['http://[::1]:4000/api/', 'http://[::1]:4000/api/'],
    ['HTTPS://LocalHost:65535/v1.2/slack_api-x~/', 'https://localhost:65535/v1.2/slack_api-x~/'],
    ['http://localhost:80/api', 'http://localhost/api/'],
    ['\thttp://127.0.0.1:8080/api/\n', 'http://127.0.0.1:8080/api/'],
  ] as const) {
    assert.equal(parseSlackApiUrl(raw), expected, raw);
    const started = startupSettings(['--stdio'], { ...env, SLACK_API_URL: raw });
    assert.ok('settings' in started, raw);
    assert.equal(started.settings.slackApiUrl, expected);
  }
});

test('SLACK_API_URL refuses anything but a loopback http(s) URL, naming the variable and never echoing the value', () => {
  const env = { SLACK_BOT_TOKEN: 'xoxb-test', SLACK_APP_TOKEN: 'xapp-test' };
  for (const [raw, why] of [
    ['', /is not a URL/],
    ['127.0.0.1:8080', /is not a URL/],
    ['localhost', /is not a URL/],
    ['ftp://127.0.0.1/api/', /must use http or https/],
    ['ws://127.0.0.1/api/', /must use http or https/],
    ['https://slack.com/api/', /must name a loopback host/],
    ['http://127.0.0.2/api/', /must name a loopback host/],
    ['http://0.0.0.0/api/', /must name a loopback host/],
    ['http://10.0.0.1/api/', /must name a loopback host/],
    ['http://localhost.evil.example/api/', /must name a loopback host/],
    ['http://127.0.0.1.nip.io/api/', /must name a loopback host/],
    ['http://[::ffff:7f00:1]/api/', /must name a loopback host/],
    ['http://user:xoxp-secret@127.0.0.1/api/', /must not carry credentials/],
    ['http://127.0.0.1/api/?token=xoxp-secret', /must not carry a query or fragment/],
    ['http://127.0.0.1/api/?', /must not carry a query or fragment/],
    ['http://127.0.0.1/api/#x', /must not carry a query or fragment/],
    // Spellings WHATWG URL parsing would repair into an accepted URL.
    ['http://@127.0.0.1:8080/api/', /must not carry credentials/],
    ['http://:@127.0.0.1:8080/api/', /must not carry credentials/],
    ['http:///127.0.0.1:8080/api/', /must be written plainly/],
    ['http:////127.0.0.1:8080/api/', /must be written plainly/],
    ['http:127.0.0.1:8080/api/', /must be written plainly/],
    ['http:/127.0.0.1:8080/api/', /must be written plainly/],
    ['http:\\127.0.0.1:8080\\api\\', /must be written plainly/],
    ['http://127.0.0.1:8080\\api/', /must be written plainly/],
    ['http:/\\127.0.0.1:8080/api/', /must be written plainly/],
    ['http://127.0.0.1:8080//api/', /must be written plainly/],
    ['http://127.0.0.1:8080/api//', /must be written plainly/],
    ['http://127.0.0.1:8080/../api/', /must be written plainly/],
    ['http://127.0.0.1:8080/api/./', /must be written plainly/],
    ['http://127.0.0.1:8080/api/..', /must be written plainly/],
    ['http://127.0.0.1:8080/%2e%2e/api/', /must be written plainly/],
    ['http://127.0.0.1:8080/a%70i/', /must be written plainly/],
    ['http://127.0.0.1:8080/a pi/', /must be written plainly/],
    ['http://127.0.0.1:8080/a\tpi/', /must be written plainly/],
    ['http://127.0.0.1:8080/api\n/', /must be written plainly/],
    ['ht\ttp://127.0.0.1:8080/api/', /must be written plainly/],
    ['http://127.0.\n0.1:8080/api/', /must be written plainly/],
    ['http://127.0.0.1:80\r80/api/', /must be written plainly/],
    ['http://127.0.0.1:/api/', /must be written plainly/],
    ['http://127.0.0.1:08080/api/', /must be written plainly/],
    ['http://127.1:8080/api/', /must be written plainly/],
    ['http://0x7f.0.0.1:8080/api/', /must be written plainly/],
    ['http://2130706433:8080/api/', /must be written plainly/],
    ['http://0177.0.0.1:8080/api/', /must be written plainly/],
    ['http://[0:0:0:0:0:0:0:1]:8080/api/', /must be written plainly/],
    ['http://loc%61lhost:8080/api/', /must be written plainly/],
  ] as const) {
    const started = startupSettings(['--stdio'], { ...env, SLACK_API_URL: raw });
    assert.ok('refusal' in started, raw);
    assert.match(started.refusal, /^SLACK_API_URL /, raw);
    assert.match(started.refusal, why, raw);
    assert.match(started.refusal, /loopback/);
    assert.doesNotMatch(started.refusal, /secret|evil|nip\.io|slack\.com|10\.0\.0\.1/, raw);
    assert.throws(() => parseSlackApiUrl(raw), raw);
  }
});
