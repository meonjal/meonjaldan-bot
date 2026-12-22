import type { App } from '@slack/bolt';
import type { Config, OtpAccount } from '../../src/config';
import { type OtpDeps, registerOtp, type SlackUser } from '../../src/features/otp';
import { base32Decode } from '../../src/otp/totp';

// RFC 6238 부록 B의 SHA1 시드를 base32로 쓴 값 (공개 테스트 값)
export const SEED_B32 = 'GEZDGNBVGY3TQOJQGEZDGNBVGY3TQOJQ';
export const SEED = Buffer.from('12345678901234567890');
// 1111111109초: 코드 081804, 남은 시간 1초 → 다음 코드 050471도 나온다
export const NOW = new Date(1111111109_000);
export const CODE = '081804';
export const NEXT = '050471';

export const MAIL = 'meonjaldan@gmail.com';
export const acc = (name: string, service?: string, account: string | undefined = MAIL, aliases?: string[]): OtpAccount => ({
  name,
  ...(account && { account }),
  ...(service && { service }),
  ...(aliases && { aliases }),
  key: base32Decode(SEED_B32),
});

/** google·github·notion 세 서비스를 같은 이메일로 쓰는 팀 */
export const TEAM = [acc('google', 'Google'), acc('github', 'GitHub'), acc('notion', 'Notion')];

type Handler = (args: Record<string, unknown>) => Promise<void>;
export interface Sent {
  response_type?: string;
  replace_original?: boolean;
  text: string;
  blocks?: Record<string, unknown>[];
}

/** registerOtp를 가짜 Slack 앱에 붙인다. 로그·감사 기록·응답을 모두 모은다. */
export function fakeOtp(
  otp: Config['otp'],
  opts: { user?: SlackUser; postOk?: boolean; deps?: OtpDeps } = {},
) {
  let command: Handler | undefined;
  let action: Handler | undefined;
  const logs: string[] = [];
  const audits: Record<string, unknown>[] = [];
  const responses: { url: string; body: Sent }[] = [];
  const log = (...a: unknown[]) => void logs.push(a.map(String).join(' '));
  const app = {
    command: (_name: string, h: Handler) => {
      command = h;
    },
    action: (_c: unknown, h: Handler) => {
      action = h;
    },
    logger: { info: log, warn: log, error: log, debug: log },
    client: {
      auth: { test: async () => ({ team_id: 'T0TEAM' }) },
      users: { info: async () => ({ user: opts.user ?? { team_id: 'T0TEAM' } }) },
      chat: {
        postMessage: async (m: Record<string, unknown>) => {
          if (opts.postOk === false) throw new Error('channel_not_found');
          audits.push(m);
          return { ok: true, ts: '1.1' };
        },
      },
    },
  };
  const config = { channels: new Map(), otp } as unknown as Config;
  const service = registerOtp(app as unknown as App, config, {
    now: () => NOW,
    lookup: async () => undefined,
    postResponse: async (url, body) => void responses.push({ url, body: body as unknown as Sent }),
    ...opts.deps,
  });

  const run = async (text: string, user = 'U1') => {
    const replies: Sent[] = [];
    await command!({
      command: { text, user_id: user, user_name: 'kim', team_id: 'T0TEAM', channel_id: 'C1', response_url: 'https://hooks.slack.test/r1' },
      ack: async () => undefined,
      respond: async (r: Sent) => void replies.push(r),
    });
    return replies;
  };
  const click = async (value: string, user = 'U1') => {
    const replies: Sent[] = [];
    await action!({
      ack: async () => undefined,
      body: { user: { id: user, team_id: 'T0TEAM' } },
      action: { action_id: `otp_code:${value}`, value },
      respond: async (r: Sent) => void replies.push(r),
    });
    return replies;
  };
  /** 로그·감사 기록 전체 (코드·비밀키가 새지 않았는지 볼 때) */
  const everything = () => [...logs, ...audits.map((a) => JSON.stringify(a))].join('\n');
  return { service, run, click, logs, audits, responses, everything };
}

export const buttonValues = (r: Sent): string[] =>
  (r.blocks ?? [])
    .filter((b) => b.type === 'actions')
    .flatMap((b) => (b.elements as { value: string }[]).map((e) => e.value));
