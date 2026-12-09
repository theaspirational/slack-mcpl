import { paginationSettings, PAGE_SETTINGS, type PaginationLimits } from './pagination.js';
import { parseAccessPolicy, type SlackAccessPolicyConfig } from './access-policy.js';
import { SLACK_ID } from './slack-angle.js';
import { toolDefinitions, validateDisabledTools } from './tools.js';
import { PathUploadReader, validatePathUploadPolicy, type PathUploadPolicy } from './upload-path.js';

const BOT_MESSAGE_ID = new RegExp(`^[BUW]${SLACK_ID}$`);

/** An expected startup refusal: report its operator guidance without a stack. */
export class StartupRefusal extends Error {}

/** Parse automatic backscroll once at startup; only decimal digits are accepted. */
export function parseBackscrollLimit(raw: string | undefined): number {
  if (raw === undefined) return 50;
  const value = raw.trim();
  if (/^[0-9]+$/.test(value) && Number(value) <= 1000) return Number(value);
  throw new Error(
    `SLACK_BACKSCROLL_LIMIT must be an integer from 0 to 1000 (0 turns automatic backscroll off), got ${JSON.stringify(raw)}`,
  );
}

/** Parse an operator switch. An absent value is off; a present value must
 *  say yes or no so a broken environment template cannot disable a guard. */
export function booleanFlag(name: string, raw: string | undefined): boolean {
  const value = raw?.trim().toLowerCase();
  if (value === undefined || value === 'false' || value === '0' || value === 'no') return false;
  if (value === 'true' || value === '1' || value === 'yes') return true;
  // Quoted as JSON, so whitespace shows and the line stays one line.
  throw new Error(`${name} must be true or false, got ${JSON.stringify(raw)}`);
}

/** Hosts SLACK_API_URL may name: this machine only, as WHATWG URL parsing
 *  normalizes them (`[::1]` keeps its brackets; `LOCALHOST` is lowercased). */
const LOOPBACK_HOSTS = new Set(['127.0.0.1', '[::1]', 'localhost']);

/** The only spelling SLACK_API_URL is taken in, checked on the value after
 *  trimming surrounding whitespace (nothing else is stripped) so WHATWG URL
 *  parsing cannot repair a different one into it: http(s):// and a loopback
 *  host written as above (scheme and host letters in any case), an optional port without leading zeros, and an
 *  optional path of plain segments. Empty userinfo (`http://@127.0.0.1/`),
 *  extra or back slashes, embedded tabs or newlines, empty or dot segments,
 *  percent-escapes and shorthand addresses (`127.1`, `0x7f.0.0.1`,
 *  `[0:0:0:0:0:0:0:1]`) are all refused rather than normalized. */
const PLAIN_SLACK_API_URL = /^https?:\/\/(?:127\.0\.0\.1|\[::1\]|localhost)(?::[1-9][0-9]{0,4})?(?:\/(?:(?!\.{1,2}(?:\/|$))[A-Za-z0-9._~-]+\/)*(?:(?!\.{1,2}$)[A-Za-z0-9._~-]+)?)?$/i;

/** Parse SLACK_API_URL, the test seam that points every Slack Web API client
 *  at a local stand-in for Slack. Unset is Slack's own (undefined). A set value
 *  must be an http(s) URL on a loopback host, with an optional port and a plain
 *  path (segments of A-Za-z0-9._~- only), and
 *  no credentials, query or fragment (the clients append the method name to it),
 *  written as such: a raw value URL parsing would only accept after repairing
 *  it is refused (PLAIN_SLACK_API_URL). Surrounding whitespace is trimmed first.
 *  The accepted value is returned normalized by URL parsing (scheme and host
 *  lowercased, a default port dropped) with a trailing slash on the path, as
 *  the Web API client would add. Refusals
 *  never echo the value, which could carry a credential. */
export function parseSlackApiUrl(raw: string | undefined): string | undefined {
  if (raw === undefined) return undefined;
  const refuse = (why: string) => new Error(
    `SLACK_API_URL ${why}; it is a test seam that only takes a loopback http(s) URL such as http://127.0.0.1:8080/api/ ` +
    '(host 127.0.0.1, [::1] or localhost); unset it to use Slack; value omitted',
  );
  const plain = raw.trim();
  let url: URL;
  try { url = new URL(plain); }
  catch { throw refuse('is not a URL'); }
  if (url.protocol !== 'http:' && url.protocol !== 'https:') throw refuse('must use http or https');
  if (!LOOPBACK_HOSTS.has(url.hostname)) throw refuse('must name a loopback host');
  if (url.username || url.password || plain.includes('@')) throw refuse('must not carry credentials');
  if (url.search || url.hash || plain.includes('?') || plain.includes('#')) throw refuse('must not carry a query or fragment');
  if (!PLAIN_SLACK_API_URL.test(plain)) throw refuse('must be written plainly as http(s)://host[:port][/path], which URL parsing would otherwise repair');
  if (!url.pathname.endsWith('/')) url.pathname += '/';
  return url.href;
}

/** Other bots admitted to live delivery: all, or bot/user IDs. */
export type BotMessagePolicy = 'all' | string[];

export interface StartupSettings {
  pagination?: Readonly<PaginationLimits>;
  accessPolicy?: SlackAccessPolicyConfig;
  useStdio: boolean;
  tcpPort: number | undefined;
  botToken: string;
  appToken: string;
  dmUsers: string[] | undefined;
  sendChannels: string[] | undefined;
  disabledTools: string[];
  disableDms: boolean;
  subscribeMemberChannels: boolean;
  ackReaction: string | undefined;
  botMessages: BotMessagePolicy | undefined;
  backscrollLimit: number;
  pathUploads?: PathUploadPolicy;
  /** SLACK_API_URL: a loopback stand-in for Slack's Web API; absent is Slack's own. */
  slackApiUrl?: string;
}

export function startupSettings(
  args: string[],
  env: Record<string, string | undefined>,
): { settings: StartupSettings } | { refusal: string } {
  const useStdio = args.includes('--stdio');
  const tcpIdx = args.indexOf('--tcp');
  const tcpPort = tcpIdx >= 0 ? parseInt(args[tcpIdx + 1], 10) : undefined;
  if (!useStdio && !tcpPort) return { refusal: 'Usage: slack-mcpl --stdio | --tcp <port>' };

  const botToken = env.SLACK_BOT_TOKEN;
  const appToken = env.SLACK_APP_TOKEN;
  if (!botToken || !appToken) return { refusal: 'SLACK_BOT_TOKEN and SLACK_APP_TOKEN environment variables are required' };

  let slackApiUrl: string | undefined;
  try { slackApiUrl = parseSlackApiUrl(env.SLACK_API_URL); }
  catch (err) { return { refusal: (err as Error).message }; }

  let pagination: Readonly<PaginationLimits>;
  try { pagination = paginationSettings(env); }
  catch (err) { return { refusal: (err as Error).message }; }
  let accessPolicy: SlackAccessPolicyConfig | undefined;
  if (env.SLACK_ACCESS_POLICY !== undefined) {
    let value: unknown;
    try { value = JSON.parse(env.SLACK_ACCESS_POLICY); }
    catch { return { refusal: 'SLACK_ACCESS_POLICY must be valid JSON; value omitted' }; }
    try { accessPolicy = parseAccessPolicy(value); }
    catch (err) {
      return { refusal: `SLACK_ACCESS_POLICY is invalid: ${policyRefusalReason(err instanceof Error ? err.message : '', value)}; value omitted` };
    }
  }
  const list = (raw: string | undefined) => raw?.split(',').map((s) => s.trim()).filter(Boolean);
  const dmUsers = list(env.SLACK_DM_USERS);
  if (env.SLACK_DM_USERS !== undefined && dmUsers!.length === 0) {
    return {
      refusal:
        'SLACK_DM_USERS is set but names no user; set it to the user IDs whose DMs it lets through, or unset it so it ' +
        'filters none (SLACK_DISABLE_DMS=true drops every DM)',
    };
  }
  const sendChannels = list(env.SLACK_SEND_CHANNELS);
  if (env.SLACK_SEND_CHANNELS !== undefined && sendChannels!.length === 0) {
    return { refusal: 'SLACK_SEND_CHANNELS is set but names no conversation; unset it to ' + (accessPolicy ? 'remove this additional write restriction' : 'allow writing anywhere') };
  }
  let botMessages: BotMessagePolicy | undefined;
  if (env.SLACK_BOT_MESSAGES !== undefined) {
    const value = env.SLACK_BOT_MESSAGES.trim();
    const ids = value.split(',').map((s) => s.trim());
    if (value === 'all') botMessages = 'all';
    else if (ids.every((id) => BOT_MESSAGE_ID.test(id))) botMessages = ids;
    else {
      const bad = ids.findIndex((id) => !BOT_MESSAGE_ID.test(id));
      return { refusal: 'SLACK_BOT_MESSAGES must be all or a comma-separated list of bot/user IDs; ' +
        `invalid entry ${bad + 1}: ${ids[bad] ? 'expected a bot/user ID' : 'empty entry'}; use uppercase B/U/W-prefixed IDs (for example B123 or U456), or unset it to restore the legacy bot-event filter` };
    }
  }
  let backscrollLimit: number;
  const disabledTools = [...new Set(list(env.SLACK_DISABLED_TOOLS) ?? [])];
  if (env.SLACK_DISABLED_TOOLS !== undefined && disabledTools.length === 0) {
    return { refusal: `SLACK_DISABLED_TOOLS is set but names no tool: ${JSON.stringify(env.SLACK_DISABLED_TOOLS)}; unset it to keep every tool; tools are ${toolDefinitions.map(tool => tool.name).join(', ')}` };
  }
  try {
    validateDisabledTools(disabledTools);
  } catch (err) {
    return { refusal: (err as Error).message };
  }
  let disableDms: boolean;
  let subscribeMemberChannels: boolean;
  try {
    backscrollLimit = parseBackscrollLimit(env.SLACK_BACKSCROLL_LIMIT);
    disableDms = booleanFlag('SLACK_DISABLE_DMS', env.SLACK_DISABLE_DMS);
    subscribeMemberChannels = booleanFlag('SLACK_SUBSCRIBE_MEMBER_CHANNELS', env.SLACK_SUBSCRIBE_MEMBER_CHANNELS);
  } catch (err) {
    // With a policy, refusals never echo values (a pasted credential would otherwise reach stderr).
    return { refusal: accessPolicy ? (err as Error).message.replace(/, got .*$/s, '; value omitted') : (err as Error).message };
  }
  let pathUploads: PathUploadPolicy | undefined;
  if (env.SLACK_PATH_UPLOADS !== undefined) {
    // Neither JSON errors nor filesystem diagnostics may echo operator input.
    try { pathUploads = validatePathUploadPolicy(JSON.parse(env.SLACK_PATH_UPLOADS)); }
    catch {
      return { refusal: 'SLACK_PATH_UPLOADS must configure restricted directories or explicit unrestricted mode, with optional maxBytes from 1 to 1073741824, as JSON' };
    }
    try {
      // Check roots and runtime support before connectSlack can authenticate.
      // The server owns its own pinned roots for its lifetime, not this probe.
      new PathUploadReader(pathUploads).close();
    } catch {
      return { refusal: 'SLACK_PATH_UPLOADS requires Linux/macOS; restricted mode also requires Python 3.9+, descriptor-path support and readable directory roots' };
    }
  }
  const ackReaction = env.SLACK_ACK_REACTION?.replace(/:/g, '').trim() || undefined;
  return {
    settings: { ...(Object.values(PAGE_SETTINGS).some(name => env[name] !== undefined) ? { pagination } : {}), useStdio, tcpPort, botToken, appToken, dmUsers, sendChannels, disabledTools, disableDms, subscribeMemberChannels, ackReaction, botMessages, backscrollLimit,
      ...(accessPolicy ? { accessPolicy } : {}),
      ...(pathUploads === undefined ? {} : { pathUploads }),
      ...(slackApiUrl === undefined ? {} : { slackApiUrl }) },
  };
}

/** The parser's reason without the rejected value: the field and what it must
 *  be, or the missing and unknown key names. Values are never echoed. */
function policyRefusalReason(message: string, value: unknown): string {
  const m = message.replace(/^Invalid Slack access policy:?\s*/, '');
  const keys = /^missing keys (.*?); unknown keys /.exec(m);
  if (keys) {
    // Unknown key names are never echoed (one could be a pasted credential);
    // a known key with the wrong case is named by its correct spelling.
    const known = ['readJoinedChannels', 'writeChannels', 'dmUsers', 'groupDms', 'historyMembershipFallbackChannels'];
    const unknown = value !== null && typeof value === 'object' ? Object.keys(value).filter(key => !known.includes(key)) : [];
    const cased = known.filter(name => unknown.some(key => key.toLowerCase() === name.toLowerCase()));
    return `missing keys ${keys[1]}; ${unknown.length} unknown key${unknown.length === 1 ? '' : 's'}` +
      (cased.length ? ` (check the spelling of ${cased.join(', ')})` : '');
  }
  const entry = /^(readJoinedChannels|writeChannels|dmUsers|groupDms|historyMembershipFallbackChannels)\[(\d+)\] rejected .*; expected (.+)$/.exec(m);
  if (entry) return `${entry[1]}[${entry[2]}] must be ${entry[3]}`;
  const field = /^(readJoinedChannels|writeChannels|dmUsers|groupDms|historyMembershipFallbackChannels) (must .+)$/.exec(m);
  if (field) return `${field[1]} ${field[2]}`;
  if (/^readJoinedChannels:false requires /.test(m)) return m;
  return 'expected a JSON object with readJoinedChannels, writeChannels and dmUsers (and optional groupDms and historyMembershipFallbackChannels)';
}
