import type { App } from '@slack/bolt';
import { describe, expect, it } from 'vitest';
import { type Config, loadConfig, parseReaction, parseWebhookUrl } from '../src/config';
import { buildPayload, postWebhook, registerMention, stripMention } from '../src/features/mention';

const SECRET_URL = 'https://hooks.example.test/wake/s3cr3t-path?token=abc';
const BOT = 'U0BOT1234';

describe('stripMention', () => {
  it('이 봇 멘션만 지우고 다른 멘션은 둔다', () => {
    expect(stripMention(`<@${BOT}> 지난주 <@U0KIM> 회의 내용 알려줘`, BOT)).toBe('지난주 <@U0KIM> 회의 내용 알려줘');
    expect(stripMention(`어제 공지 요약해 줘 <@${BOT}>`, BOT)).toBe('어제 공지 요약해 줘');
    expect(stripMention(`<@${BOT}>\n  첫 줄\n둘째 줄`, BOT)).toBe('첫 줄\n둘째 줄');
    expect(stripMention('<@U0ANY> 질문', undefined)).toBe('질문');
  });
});

describe('buildPayload', () => {
  const ev = { channel: 'C0GEN', ts: '1765000000.000200', user: 'U0KIM', text: `<@${BOT}> 회의록 어디 있어?`, team: 'T0TEAM' };

  it('스레드 밖 멘션이면 메시지 ts 자체가 답을 달 스레드다', () => {
    expect(
      buildPayload(ev, {
        botUserId: BOT,
        channelName: 'general',
        userName: '김먼잘',
        permalink: 'https://meonjaldan.slack.com/archives/C0GEN/p1765000000000200',
        eventId: 'Ev1',
      }),
    ).toEqual({
      channel: 'C0GEN',
      channel_name: 'general',
      ts: '1765000000.000200',
      thread_ts: '1765000000.000200',
      user: 'U0KIM',
      user_name: '김먼잘',
      text: '회의록 어디 있어?',
      raw_text: `<@${BOT}> 회의록 어디 있어?`,
      permalink: 'https://meonjaldan.slack.com/archives/C0GEN/p1765000000000200',
      team: 'T0TEAM',
      event_id: 'Ev1',
    });
  });

  it('스레드 안 멘션이면 부모 ts, 모르는 값은 빼고 보낸다', () => {
    const p = buildPayload({ ...ev, thread_ts: '1765000000.000100', team: undefined }, { botUserId: BOT, team: 'T0BODY' });
    expect(p.thread_ts).toBe('1765000000.000100');
    expect(p.team).toBe('T0BODY');
    expect(Object.keys(p)).not.toContain('channel_name');
    expect(Object.keys(p)).not.toContain('permalink');
  });
});

describe('postWebhook', () => {
  const payload = buildPayload({ channel: 'C1', ts: '1.000001', text: 'hi' }, {});

  it('JSON으로 POST한다', async () => {
    const seen: { url: string; init: RequestInit }[] = [];
    const fake = (async (url: string, init: RequestInit) => {
      seen.push({ url, init });
      return new Response('{}', { status: 202 });
    }) as unknown as typeof fetch;
    expect(await postWebhook(SECRET_URL, payload, fake)).toEqual({ ok: true, status: 202 });
    expect(seen[0].url).toBe(SECRET_URL);
    expect(seen[0].init.method).toBe('POST');
    expect(JSON.parse(seen[0].init.body as string)).toEqual(payload);
    expect((seen[0].init.headers as Record<string, string>)['Content-Type']).toContain('application/json');
  });

  it('시간 초과·HTTP 오류·연결 실패를 알려 주되 주소는 담지 않는다', async () => {
    const hang = ((_u: string, init: RequestInit) =>
      new Promise((_, reject) => init.signal!.addEventListener('abort', () => reject(init.signal!.reason)))) as unknown as typeof fetch;
    expect(await postWebhook(SECRET_URL, payload, hang, 20)).toEqual({ ok: false, error: '0.02초 안에 응답 없음' });

    const bad = (async () => new Response('no', { status: 500 })) as unknown as typeof fetch;
    expect(await postWebhook(SECRET_URL, payload, bad)).toEqual({ ok: false, status: 500, error: 'HTTP 500' });

    const refused = (async () => {
      throw Object.assign(new TypeError(`fetch failed ${SECRET_URL}`), { cause: { code: 'ECONNREFUSED' } });
    }) as unknown as typeof fetch;
    const r = await postWebhook(SECRET_URL, payload, refused);
    expect(r).toEqual({ ok: false, error: 'ECONNREFUSED' });
    expect(JSON.stringify(r)).not.toContain('s3cr3t');
  });
});

describe('설정', () => {
  const base = { SLACK_BOT_TOKEN: 'xoxb-1', SLACK_SIGNING_SECRET: 's', RELAY_API_KEYS: 'k'.repeat(32) };

  it('MENTION_WEBHOOK_URL이 없으면 끄고, 리액션 기본값은 eyes', () => {
    expect(loadConfig(base).mention).toEqual({ webhookUrl: undefined, ackReaction: 'eyes' });
    expect(loadConfig({ ...base, MENTION_WEBHOOK_URL: ' ', MENTION_ACK_REACTION: '' }).mention).toEqual({
      webhookUrl: undefined,
      ackReaction: undefined,
    });
    expect(parseReaction(':white_check_mark:')).toBe('white_check_mark');
    expect(parseReaction('false')).toBeUndefined();
  });

  it('잘못된 주소 오류에는 주소를 담지 않는다', () => {
    expect(parseWebhookUrl(SECRET_URL)).toBe(SECRET_URL);
    for (const bad of ['not a url s3cr3t', 'ftp://x/s3cr3t']) {
      let msg = '';
      try {
        parseWebhookUrl(bad);
      } catch (err) {
        msg = (err as Error).message;
      }
      expect(msg).toContain('MENTION_WEBHOOK_URL');
      expect(msg).not.toContain('s3cr3t');
    }
  });
});

// ------------------------------------------------------------------ 등록 (가짜 Bolt 앱)

type Handler = (args: Record<string, unknown>) => Promise<void>;

function fakeApp() {
  const handlers: Handler[] = [];
  const logs: string[] = [];
  const reactions: Record<string, unknown>[] = [];
  const log = (...a: unknown[]) => void logs.push(a.map(String).join(' '));
  const app = {
    event: (name: string, h: Handler) => {
      if (name === 'app_mention') handlers.push(h);
    },
    logger: { info: log, warn: log, error: log, debug: log },
    client: {
      conversations: { info: async () => ({ channel: { name: 'general' } }) },
      users: { info: async () => ({ user: { name: 'kim', profile: { display_name: '킴', real_name: '김먼잘' } } }) },
      chat: { getPermalink: async () => ({ permalink: 'https://meonjaldan.slack.com/archives/C0GEN/p1' }) },
      reactions: {
        add: async (r: Record<string, unknown>) => {
          reactions.push(r);
          return { ok: true };
        },
      },
    },
  };
  const mention = async (text: string, extra: Record<string, unknown> = {}) => {
    for (const h of handlers) {
      await h({
        event: { type: 'app_mention', channel: 'C0GEN', ts: '1765000000.000200', user: 'U0KIM', text, ...extra },
        context: { botUserId: BOT, botId: 'B0BOT' },
        body: { team_id: 'T0TEAM', event_id: 'Ev1' },
      });
    }
  };
  return { app: app as unknown as App, mention, logs, reactions, handlers };
}

const config = (mention: Config['mention']) => ({ mention }) as unknown as Config;

describe('registerMention', () => {
  it('MENTION_WEBHOOK_URL이 없으면 멘션을 듣지 않는다', () => {
    const f = fakeApp();
    registerMention(f.app, config({ ackReaction: 'eyes' }));
    expect(f.handlers).toHaveLength(0);
  });

  it('멘션을 넘기고 리액션을 달며, ping·봇 자신·같은 이벤트 재전송은 넘기지 않는다', async () => {
    const f = fakeApp();
    const sent: Record<string, unknown>[] = [];
    const fake = (async (_u: string, init: RequestInit) => {
      sent.push(JSON.parse(init.body as string));
      return new Response('', { status: 200 });
    }) as unknown as typeof fetch;
    registerMention(f.app, config({ webhookUrl: SECRET_URL, ackReaction: 'eyes' }), { fetch: fake });

    await f.mention(`<@${BOT}> 지난주 회의록 찾아줘`, { thread_ts: '1765000000.000100' });
    expect(sent).toEqual([
      {
        channel: 'C0GEN',
        channel_name: 'general',
        ts: '1765000000.000200',
        thread_ts: '1765000000.000100',
        user: 'U0KIM',
        user_name: '킴',
        text: '지난주 회의록 찾아줘',
        raw_text: `<@${BOT}> 지난주 회의록 찾아줘`,
        permalink: 'https://meonjaldan.slack.com/archives/C0GEN/p1',
        team: 'T0TEAM',
        event_id: 'Ev1',
      },
    ]);
    expect(f.reactions).toEqual([{ channel: 'C0GEN', timestamp: '1765000000.000200', name: 'eyes' }]);

    await f.mention(`<@${BOT}> 지난주 회의록 찾아줘`); // 같은 ts 재전송
    await f.mention(`<@${BOT}> ping`, { ts: '2.000001' });
    await f.mention(`<@${BOT}> 답변`, { ts: '3.000001', user: BOT });
    expect(sent).toHaveLength(1);
    expect(f.logs.join('\n')).not.toContain('s3cr3t');
  });

  it('리액션을 끄면 달지 않고, 실패는 로그만 남긴다(주소 없이)', async () => {
    const f = fakeApp();
    const down = (async () => {
      throw Object.assign(new TypeError('fetch failed'), { cause: { code: 'ECONNREFUSED' } });
    }) as unknown as typeof fetch;
    registerMention(f.app, config({ webhookUrl: SECRET_URL }), { fetch: down });
    await f.mention(`<@${BOT}> 질문`);
    expect(f.reactions).toEqual([]);
    expect(f.logs.some((l) => l.includes('넘기기 실패 (ECONNREFUSED)'))).toBe(true);
    expect(f.logs.join('\n')).not.toContain('s3cr3t');
  });
});
