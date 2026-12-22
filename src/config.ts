import { z } from 'zod';

/**
 * 환경 변수에서 설정을 읽는다. 비밀값은 저장소에 두지 않고 .env(또는 launchd 환경)로만 넣는다.
 */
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
    .default('YAPP-Github/meonjaldan-bot'),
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

export function parseApiKeys(raw: string): string[] {
  const keys = raw
    .split(',')
    .map((k) => k.trim())
    .filter(Boolean);
  for (const k of keys) {
    if (k.length < 32) {
      throw new Error('RELAY_API_KEYS의 각 키는 32자 이상이어야 합니다 (openssl rand -hex 32 권장)');
    }
  }
  if (keys.length === 0) throw new Error('RELAY_API_KEYS에 키가 없습니다');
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
  return {
    slackBotToken: e.SLACK_BOT_TOKEN,
    slackSigningSecret: e.SLACK_SIGNING_SECRET,
    apiKeys: parseApiKeys(e.RELAY_API_KEYS),
    channels: parseChannels(e.CHANNELS),
    port: e.PORT,
    host: e.HOST,
    rateLimitPerMin: e.RATE_LIMIT_PER_MIN,
    logLevel: e.LOG_LEVEL,
    appHome: e.MEONJALDAN_HOME ?? process.cwd(),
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
  };
}
