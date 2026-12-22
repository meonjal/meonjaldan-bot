import path from 'node:path';
import { z } from 'zod';
import { base32Decode } from './otp/totp';

/**
 * 환경 변수에서 설정을 읽는다. 비밀값은 저장소에 두지 않고 .env(또는 launchd 환경)로만 넣는다.
 */
/** manifest.json의 Slack Request URL과 같은 외부 주소 */
export const DEFAULT_PUBLIC_URL = 'https://meonjaldan-bot.kkardy.dev';

const EnvSchema = z.object({
  SLACK_BOT_TOKEN: z.string().startsWith('xoxb-', 'SLACK_BOT_TOKEN은 xoxb-로 시작해야 합니다'),
  SLACK_SIGNING_SECRET: z.string().min(1, 'SLACK_SIGNING_SECRET이 비어 있습니다'),
  // 쉼표로 구분한 API 키 목록. 호출하는 곳마다 다른 키를 주면 하나만 바꾸기 쉽다.
  RELAY_API_KEYS: z.string().min(1, 'RELAY_API_KEYS가 비어 있습니다'),
  // (선택) 별칭=채널ID 목록. 채널 이름이 바뀌어도 같은 곳에 올리고 싶을 때만 쓴다.
  // 비워 두면 채널 이름(#reference)이나 ID로 어느 공개 채널에든 올린다.
  CHANNELS: z.string().default(''),
  PORT: z.coerce.number().int().positive().default(4736),
  // 기본은 localhost에만 열어 둔다. 외부 접근은 Cloudflare Tunnel이 localhost로 연결해 준다.
  HOST: z.string().default('127.0.0.1'),
  RATE_LIMIT_PER_MIN: z.coerce.number().int().positive().default(60),
  LOG_LEVEL: z.enum(['debug', 'info', 'warn', 'error']).default('info'),
  // 맥 미니 설치 경로(.env, releases/, current 가 있는 곳). launchd가 넣어 준다.
  MEONJALDAN_HOME: z.string().optional(),
  // 배포할 코드가 있는 GitHub 저장소 (공개 저장소라 CI 조회에 토큰이 필요 없다)
  GITHUB_REPO: z
    .string()
    .regex(/^[\w.-]+\/[\w.-]+$/, 'GITHUB_REPO는 owner/repo 형식이어야 합니다')
    .default('meonjal/meonjaldan-bot'),
  // /deploy 기록을 남길 채널 (이름 또는 ID). 어느 채널에서 /deploy를 입력해도 기록은 여기에 모인다.
  DEPLOY_CHANNEL: z.string().min(1).default('deploy'),
  // (선택) 노션 일정 DB. 둘 다 있어야 /calendar가 켜진다. 토큰은 Notion integration의 Internal secret.
  NOTION_TOKEN: z.string().optional(),
  NOTION_CALENDAR_ID: z.string().optional(),
  // 일정 DB의 날짜 속성 이름
  NOTION_DATE_PROPERTY: z.string().min(1).default('Date'),
  // (선택) 일정 자동 공지 채널 (이름 또는 ID). 비우면 자동 공지는 끈다.
  CALENDAR_CHANNEL: z.string().optional(),
  // 자동 공지 시각 (KST, 0~23시)
  CALENDAR_NOTIFY_HOUR: z.coerce.number().int().min(0).max(23).default(9),
  FIGMA_WEBHOOK_PASSCODE: z.string().trim().max(100).default(''),
  FIGMA_SLACK_WEBHOOK_URL: z.string().trim().default(''),
  // (선택) /otp 공용 계정 서비스별 2단계 인증(TOTP) 비밀키 JSON. 형식은 parseOtpAccounts 참고. 비우면 /otp는 꺼진다.
  OTP_ACCOUNTS: z.string().optional(),
  // (선택) /otp를 쓸 수 있는 Slack 사용자 ID (쉼표 구분). 비우면 워크스페이스 멤버 누구나(봇·게스트 제외)
  OTP_ALLOWED_USERS: z.string().default(''),
  // (선택) /otp 사용 기록(누가·언제·어느 계정)을 남길 채널. 코드 값은 남기지 않는다.
  OTP_LOG_CHANNEL: z.string().optional(),
  // (선택) /otp 입력을 규칙으로 정하지 못할 때 넘길 웹훅 (Orca verification 봇). 비우면 후보 버튼만 보여 준다.
  OTP_RESOLVER_WEBHOOK_URL: z.union([z.literal(''), z.url({ protocol: /^https?$/ })]).optional(),
  // verification이 해석 결과를 돌려줄 때(POST /api/v1/otp/resolve) 쓰는 API 키 (쉼표 구분). 중계 API 키와 따로 둔다.
  OTP_RESOLVER_API_KEY: z.string().optional(),
  // (선택) 이 서버의 외부 주소. 웹훅에 돌려줄 주소(callback_url)를 만들 때 쓴다. 기본 DEFAULT_PUBLIC_URL
  PUBLIC_URL: z.union([z.literal(''), z.url({ protocol: /^https?$/ })]).default(''),
  // Slack 대화 보관 (SQLite). false면 매일 동기화와 실시간 저장을 끈다.
  ARCHIVE_ENABLED: z.string().optional(),
  // 보관 DB 파일. 기본 MEONJALDAN_HOME/.archive/slack.db (릴리스 밖이라 /deploy해도 유지)
  ARCHIVE_DB_PATH: z.string().optional(),
  // 매일 동기화 시각 (KST, 0~23시)
  ARCHIVE_HOUR: z.coerce.number().int().min(0).max(23).default(4),
  // 봇이 없는 공개 채널에 자동으로 들어가서 받을지
  ARCHIVE_AUTO_JOIN: z.string().optional(),
  // 최근 며칠 안의 글·스레드를 매번 다시 확인할지 (새 답글·수정·삭제 반영)
  ARCHIVE_THREAD_DAYS: z.coerce.number().int().min(1).max(365).default(30),
  // (선택) 봇을 멘션하면 이 주소로 POST(JSON)한다. 비밀값으로 다룬다(로그에 남기지 않음).
  MENTION_WEBHOOK_URL: z.string().optional(),
  // 멘션을 넘겼다는 표시로 원 메시지에 달 리액션 이름. 비우거나 false면 달지 않는다.
  MENTION_ACK_REACTION: z.string().optional(),
});

export interface Config {
  slackBotToken: string;
  slackSigningSecret: string;
  apiKeys: string[];
  channels: Map<string, string>;
  port: number;
  host: string;
  rateLimitPerMin: number;
  logLevel: 'debug' | 'info' | 'warn' | 'error';
  appHome: string;
  githubRepo: string;
  deployChannel: string;
  figma?: { passcode: string; slackWebhookUrl: string };
  /** NOTION_TOKEN과 NOTION_CALENDAR_ID가 모두 있을 때만 채운다 */
  calendar?: {
    notionToken: string;
    databaseId: string;
    dateProperty: string;
    channel?: string;
    notifyHour: number;
  };
  /** OTP_ACCOUNTS에 계정이 하나 이상 있을 때만 채운다 */
  otp?: OtpConfig;
  /** ARCHIVE_ENABLED=false면 undefined */
  archive?: ArchiveConfig;
  mention: MentionConfig;
}

export interface ArchiveConfig {
  dbPath: string;
  hour: number;
  autoJoin: boolean;
  threadDays: number;
}

export interface MentionConfig {
  /** 비밀값. 로그에 남기지 않는다. 없으면 멘션 전달을 끈다 */
  webhookUrl?: string;
  /** 받았다는 표시 리액션 (콜론 없이, 예: eyes). 없으면 달지 않는다 */
  ackReaction?: string;
}

/** true/false 환경 변수. 비어 있으면 기본값 */
export function parseFlag(raw: string | undefined, envName: string, def: boolean): boolean {
  const v = (raw ?? '').trim().toLowerCase();
  if (v === '') return def;
  if (['true', '1', 'yes', 'on'].includes(v)) return true;
  if (['false', '0', 'no', 'off'].includes(v)) return false;
  throw new Error(`${envName}는 true 또는 false여야 합니다`);
}

/** MENTION_WEBHOOK_URL 확인. 오류 메시지에 주소(비밀값)를 넣지 않는다. */
export function parseWebhookUrl(raw: string | undefined): string | undefined {
  const v = (raw ?? '').trim();
  if (!v) return undefined;
  let u: URL;
  try {
    u = new URL(v);
  } catch {
    throw new Error('MENTION_WEBHOOK_URL이 올바른 주소가 아닙니다');
  }
  if (u.protocol !== 'https:' && u.protocol !== 'http:') throw new Error('MENTION_WEBHOOK_URL은 http(s) 주소여야 합니다');
  return v;
}

export function parseReaction(raw: string | undefined): string | undefined {
  const v = (raw ?? 'eyes').trim().replace(/^:|:$/g, '');
  if (v === '' || ['false', 'off', 'no', '0'].includes(v.toLowerCase())) return undefined;
  if (!/^[a-z0-9_+'-]+$/.test(v)) throw new Error('MENTION_ACK_REACTION은 이모지 이름이어야 합니다 (예: eyes)');
  return v;
}

/**
 * MEONJALDAN_HOME이 없을 때의 설치 경로. 맥 미니에서 `cd ~/meonjaldan-bot/current && npm run archive`처럼
 * 릴리스 폴더(releases/<커밋>) 안에서 실행하면 그 두 단계 위를 쓴다. 그래야 .archive·.calendar가 릴리스 밖에 남는다.
 */
export function defaultHome(cwd: string = process.cwd()): string {
  return path.basename(path.dirname(cwd)) === 'releases' ? path.dirname(path.dirname(cwd)) : cwd;
}

export interface OtpAccount {
  /** OTP_ACCOUNTS의 키. 공백 없는 짧은 식별자 (예: google) */
  name: string;
  /** (선택) 로그인 계정. 보통 이메일 (예: meonjaldan@gmail.com) */
  account?: string;
  /** (선택) 서비스 이름 (예: Google, GitHub) */
  service?: string;
  /** (선택) /otp 뒤에 쓸 다른 이름들 (예: ["회사메일"]). 흔한 서비스 이름은 내장되어 있다. */
  aliases?: string[];
  /** base32를 푼 비밀키. 로그에 남기지 않는다. */
  key: Buffer;
}

export interface OtpConfig {
  accounts: OtpAccount[];
  /** 비어 있으면 워크스페이스 멤버 누구나 */
  allowedUsers: string[];
  logChannel?: string;
  /** (선택) 규칙으로 정하지 못한 입력을 verification 봇에게 넘기는 설정 */
  resolver?: OtpResolverConfig;
}

export interface OtpResolverConfig {
  webhookUrl: string;
  /** POST /api/v1/otp/resolve 인증 키 */
  apiKeys: string[];
  /** 웹훅 본문의 callback_url */
  callbackUrl: string;
}

/** 노션 URL이나 ID에서 32자리 DB ID를 뽑는다. */
export function parseNotionId(raw: string): string {
  const compact = raw.replace(/-/g, '');
  const m = compact.match(/([0-9a-f]{32})(?:[?#]|$)/i) ?? compact.match(/([0-9a-f]{32})/i);
  if (!m) throw new Error('NOTION_CALENDAR_ID는 노션 DB 링크나 32자리 ID여야 합니다');
  return m[1].toLowerCase();
}

const CHANNEL_ID = /^[CGD][A-Z0-9]{6,}$/;

export function parseChannels(raw: string): Map<string, string> {
  const map = new Map<string, string>();
  for (const part of raw.split(',')) {
    const entry = part.trim();
    if (!entry) continue;
    const eq = entry.indexOf('=');
    if (eq <= 0) {
      throw new Error(`CHANNELS 형식 오류: "${entry}" (별칭=채널ID 형식이어야 합니다)`);
    }
    const alias = entry.slice(0, eq).trim().replace(/^#/, '').toLowerCase();
    const id = entry.slice(eq + 1).trim();
    if (!CHANNEL_ID.test(id)) {
      throw new Error(`CHANNELS 형식 오류: "${alias}"의 채널 ID "${id}"가 올바르지 않습니다`);
    }
    map.set(alias, id);
  }
  return map;
}

const OTP_FORMAT = '{"식별자": {"account": "이메일", "service": "서비스", "secret": "BASE32비밀키"}}';
const OTP_FIELDS = new Set(['account', 'service', 'secret', 'aliases']);

/**
 * OTP_ACCOUNTS를 읽는다. 두 형식을 함께 쓸 수 있다.
 *   {"google": {"account": "meonjaldan@gmail.com", "service": "Google", "secret": "BASE32"}}
 *   {"meonjaldan": "BASE32"}   (예전 형식: 식별자와 비밀키만)
 * 오류 메시지에는 비밀키(와 JSON 원문)를 절대 넣지 않는다.
 * JSON.parse 오류는 입력 일부를 메시지에 담기 때문에 그대로 던지지 않는다.
 */
export function parseOtpAccounts(raw: string | undefined): OtpAccount[] {
  if (!raw || !raw.trim()) return [];
  let parsed: unknown;
  try {
    parsed = JSON.parse(raw);
  } catch {
    throw new Error(`OTP_ACCOUNTS는 ${OTP_FORMAT} 형식의 JSON이어야 합니다`);
  }
  if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed)) {
    throw new Error(`OTP_ACCOUNTS는 ${OTP_FORMAT} 형식의 JSON 객체여야 합니다`);
  }
  const accounts: OtpAccount[] = [];
  const seen = new Set<string>();
  for (const [rawName, value] of Object.entries(parsed)) {
    const name = rawName.trim();
    if (!name || /\s/.test(name) || name.length > 40) {
      throw new Error(`OTP_ACCOUNTS 식별자 "${rawName}"은 공백 없이 40자 이하여야 합니다 (/otp <식별자>로 고르기 때문)`);
    }
    if (seen.has(name.toLowerCase())) throw new Error(`OTP_ACCOUNTS 식별자 "${name}"이 중복됩니다`);

    let secret: unknown = value;
    let account: string | undefined;
    let service: string | undefined;
    let aliases: string[] | undefined;
    if (value && typeof value === 'object' && !Array.isArray(value)) {
      const v = value as Record<string, unknown>;
      const unknown = Object.keys(v).filter((k) => !OTP_FIELDS.has(k));
      if (unknown.length > 0) {
        throw new Error(`OTP_ACCOUNTS "${name}"에 모르는 항목이 있습니다: ${unknown.join(', ')} (account, service, secret, aliases만 씁니다)`);
      }
      for (const field of ['account', 'service'] as const) {
        if (v[field] !== undefined && typeof v[field] !== 'string') {
          throw new Error(`OTP_ACCOUNTS "${name}"의 ${field}는 문자열이어야 합니다`);
        }
      }
      account = (v.account as string | undefined)?.trim() || undefined;
      service = (v.service as string | undefined)?.trim() || undefined;
      if (v.aliases !== undefined) {
        if (!Array.isArray(v.aliases) || v.aliases.some((x) => typeof x !== 'string')) {
          throw new Error(`OTP_ACCOUNTS "${name}"의 aliases는 문자열 목록이어야 합니다`);
        }
        aliases = (v.aliases as string[]).map((x) => x.trim()).filter(Boolean);
      }
      secret = v.secret;
    }
    if (typeof secret !== 'string') throw new Error(`OTP_ACCOUNTS "${name}"의 비밀키(secret)는 문자열이어야 합니다`);
    let key: Buffer;
    try {
      key = base32Decode(secret);
    } catch {
      throw new Error(`OTP_ACCOUNTS "${name}"의 비밀키가 base32 형식이 아닙니다 (A~Z, 2~7)`);
    }
    // RFC 4226은 128비트 이상을 권하고, Google 키는 160비트(base32 32자)다. 잘못 붙여 넣은 값을 거른다.
    if (key.length < 10) throw new Error(`OTP_ACCOUNTS "${name}"의 비밀키가 너무 짧습니다 (base32 16자 이상)`);
    seen.add(name.toLowerCase());
    accounts.push({
      name,
      ...(account && { account }),
      ...(service && { service }),
      ...(aliases?.length && { aliases }),
      key,
    });
  }
  return accounts;
}

const USER_ID = /^[UW][A-Z0-9]{2,}$/;

export function parseUserIds(raw: string, envName: string): string[] {
  const ids = raw
    .split(',')
    .map((s) => s.trim())
    .filter(Boolean);
  for (const id of ids) {
    if (!USER_ID.test(id)) throw new Error(`${envName} 형식 오류: "${id}"는 Slack 사용자 ID(U로 시작)가 아닙니다`);
  }
  return ids;
}

export function parseApiKeys(raw: string, envName = 'RELAY_API_KEYS'): string[] {
  const keys = raw
    .split(',')
    .map((k) => k.trim())
    .filter(Boolean);
  for (const k of keys) {
    if (k.length < 32) {
      throw new Error(`${envName}의 각 키는 32자 이상이어야 합니다 (openssl rand -hex 32 권장)`);
    }
  }
  if (keys.length === 0) throw new Error(`${envName}에 키가 없습니다`);
  return keys;
}

export function loadConfig(env: NodeJS.ProcessEnv = process.env): Config {
  const parsed = EnvSchema.safeParse(env);
  if (!parsed.success) {
    const msg = parsed.error.issues.map((i) => `- ${i.path.join('.')}: ${i.message}`).join('\n');
    throw new Error(`환경 변수 설정 오류:\n${msg}`);
  }
  const e = parsed.data;
  const passcode = e.FIGMA_WEBHOOK_PASSCODE;
  const slackWebhookUrl = e.FIGMA_SLACK_WEBHOOK_URL;
  if (passcode || slackWebhookUrl) {
    if (passcode.length < 32) {
      throw new Error('FIGMA_WEBHOOK_PASSCODE는 32~100자여야 합니다');
    }
    if (!/^https:\/\/hooks\.slack(?:-gov)?\.com\/services\/(?:[\w-]+\/){2}[\w-]+$/.test(slackWebhookUrl)) {
      throw new Error('FIGMA_SLACK_WEBHOOK_URL에 Slack Incoming Webhook URL을 넣어야 합니다');
    }
  }
  const appHome = e.MEONJALDAN_HOME ?? defaultHome();
  return {
    slackBotToken: e.SLACK_BOT_TOKEN,
    slackSigningSecret: e.SLACK_SIGNING_SECRET,
    apiKeys: parseApiKeys(e.RELAY_API_KEYS),
    channels: parseChannels(e.CHANNELS),
    port: e.PORT,
    host: e.HOST,
    rateLimitPerMin: e.RATE_LIMIT_PER_MIN,
    logLevel: e.LOG_LEVEL,
    appHome,
    githubRepo: e.GITHUB_REPO,
    deployChannel: e.DEPLOY_CHANNEL,
    figma: passcode ? { passcode, slackWebhookUrl } : undefined,
    calendar:
      e.NOTION_TOKEN && e.NOTION_CALENDAR_ID
        ? {
            notionToken: e.NOTION_TOKEN,
            databaseId: parseNotionId(e.NOTION_CALENDAR_ID),
            dateProperty: e.NOTION_DATE_PROPERTY,
            channel: e.CALENDAR_CHANNEL?.trim() || undefined,
            notifyHour: e.CALENDAR_NOTIFY_HOUR,
          }
        : undefined,
    otp: otpConfig(e),
    archive: parseFlag(e.ARCHIVE_ENABLED, 'ARCHIVE_ENABLED', true)
      ? {
          dbPath: path.resolve(appHome, e.ARCHIVE_DB_PATH?.trim() || path.join('.archive', 'slack.db')),
          hour: e.ARCHIVE_HOUR,
          autoJoin: parseFlag(e.ARCHIVE_AUTO_JOIN, 'ARCHIVE_AUTO_JOIN', true),
          threadDays: e.ARCHIVE_THREAD_DAYS,
        }
      : undefined,
    mention: {
      webhookUrl: parseWebhookUrl(e.MENTION_WEBHOOK_URL),
      ackReaction: parseReaction(e.MENTION_ACK_REACTION),
    },
  };
}

function otpConfig(e: z.infer<typeof EnvSchema>): OtpConfig | undefined {
  const list = parseOtpAccounts(e.OTP_ACCOUNTS);
  if (list.length === 0) return undefined;
  const webhookUrl = e.OTP_RESOLVER_WEBHOOK_URL?.trim() || undefined;
  const keys = e.OTP_RESOLVER_API_KEY?.trim() || undefined;
  if (!!webhookUrl !== !!keys) {
    throw new Error('OTP_RESOLVER_WEBHOOK_URL과 OTP_RESOLVER_API_KEY는 둘 다 넣거나 둘 다 비워야 합니다');
  }
  return {
    accounts: list,
    allowedUsers: parseUserIds(e.OTP_ALLOWED_USERS, 'OTP_ALLOWED_USERS'),
    logChannel: e.OTP_LOG_CHANNEL?.trim() || undefined,
    resolver:
      webhookUrl && keys
        ? {
            webhookUrl,
            apiKeys: parseApiKeys(keys, 'OTP_RESOLVER_API_KEY'),
            callbackUrl: `${(e.PUBLIC_URL || DEFAULT_PUBLIC_URL).replace(/\/+$/, '')}/api/v1/otp/resolve`,
          }
        : undefined,
  };
}
