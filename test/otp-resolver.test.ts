import express from 'express';
import request from 'supertest';
import { afterEach, describe, expect, it, vi } from 'vitest';
import type { Config } from '../src/config';
import { RESOLVE_TIMEOUT_NOTE, RESOLVING } from '../src/features/otp';
import { otpResolveRouter, type WebhookBody } from '../src/otp/resolver';
import { buildServer } from '../src/server';
import { buttonValues, CODE, fakeOtp, MAIL, SEED_B32, TEAM } from './helpers/otpFake';

const HOOK = 'https://orca.example/hooks/verification';
const CALLBACK = 'https://meonjaldan-bot.kkardy.dev/api/v1/otp/resolve';
const KEY = 'v'.repeat(64);
const RESPONSE_URL = 'https://hooks.slack.test/r1';

/** 웹훅을 받는 가짜 fetch */
function webhook(status = 200) {
  const calls: { url: string; body: WebhookBody }[] = [];
  const fn = vi.fn(async (url: string | URL | Request, init?: RequestInit) => {
    calls.push({ url: String(url), body: JSON.parse(String(init?.body)) as WebhookBody });
    return new Response('{}', { status });
  });
  return { fn: fn as unknown as typeof fetch, calls };
}

function setup(opts: { status?: number; fetchThrows?: boolean; logChannel?: string; ttl?: number } = {}) {
  const hook = webhook(opts.status);
  const fetchFn = opts.fetchThrows
    ? ((async () => {
        throw new Error('fetch failed');
      }) as unknown as typeof fetch)
    : hook.fn;
  const f = fakeOtp(
    {
      accounts: TEAM,
      allowedUsers: [],
      logChannel: opts.logChannel,
      resolver: { webhookUrl: HOOK, apiKeys: [KEY], callbackUrl: CALLBACK },
    },
    { deps: { fetch: fetchFn, resolveTtlMs: opts.ttl } },
  );
  return { ...f, hook };
}

afterEach(() => {
  vi.useRealTimers();
});

describe('애매한 입력은 verification 웹훅으로', () => {
  it('규칙으로 정해지면 웹훅을 부르지 않는다', async () => {
    const s = setup();
    const [r] = await s.run('깃허브 2fa');
    expect(r.text).toContain(`\`${CODE}\``);
    expect(s.hook.calls).toHaveLength(0);
  });

  it('정하지 못하면 "알아보는 중"을 먼저 보내고, 웹훅에 비밀키·코드 없이 넘긴다', async () => {
    const s = setup();
    const replies = await s.run(`<mailto:${MAIL}|${MAIL}> 로그인`);
    expect(replies).toEqual([{ response_type: 'ephemeral', text: RESOLVING }]);
    expect(s.hook.calls).toHaveLength(1);
    const { url, body } = s.hook.calls[0];
    expect(url).toBe(HOOK);
    expect(body).toEqual({
      request_id: expect.stringMatching(/^[\w-]{20,}$/),
      text: `<mailto:${MAIL}|${MAIL}> 로그인`,
      user_id: 'U1',
      user_name: 'kim',
      accounts: [
        { id: 'google', account: MAIL, service: 'Google', aliases: [] },
        { id: 'github', account: MAIL, service: 'GitHub', aliases: [] },
        { id: 'notion', account: MAIL, service: 'Notion', aliases: [] },
      ],
      rule_candidates: ['google', 'github', 'notion'],
      callback_url: CALLBACK,
    });
    const raw = JSON.stringify(body);
    for (const secret of [SEED_B32, CODE, 'key']) expect(raw).not.toContain(secret);
    expect(s.responses).toHaveLength(0);
  });

  it('웹훅이 실패하면 바로 후보 버튼으로 바꿔 보낸다', async () => {
    for (const s of [setup({ status: 500 }), setup({ fetchThrows: true })]) {
      await s.run('드롭박스');
      expect(s.responses).toHaveLength(1);
      expect(s.responses[0].url).toBe(RESPONSE_URL);
      expect(s.responses[0].body).toMatchObject({ response_type: 'ephemeral', replace_original: true });
      expect(buttonValues(s.responses[0].body)).toEqual(['google', 'github', 'notion']);
      // 실패한 요청은 남지 않는다
      expect((await s.service.resolve({ request_id: 'x', account_id: 'google' })).status).toBe(404);
    }
  });
});

describe('verification의 답 (resolve)', () => {
  const ask = async (s: ReturnType<typeof setup>, text = MAIL) => {
    await s.run(text);
    return s.hook.calls[0].body.request_id;
  };

  it('account_id가 오면 그 사람에게만 코드를 보내고, 응답에는 코드가 없다', async () => {
    const s = setup({ logChannel: 'C0LOG1234' });
    const id = await ask(s);
    const r = await s.service.resolve({ request_id: id, account_id: 'github' });
    expect(r).toEqual({ status: 200, body: { ok: true } });
    expect(JSON.stringify(r)).not.toContain(CODE);
    expect(s.responses).toHaveLength(1);
    const sent = s.responses[0];
    expect(sent.url).toBe(RESPONSE_URL);
    expect(sent.body).toMatchObject({ response_type: 'ephemeral', replace_original: true });
    expect(sent.body.text).toContain(`_${MAIL} · GitHub로 이해했어요 (verification 해석)_`);
    expect(sent.body.text).toContain(`\`${CODE}\``);
    expect(String(s.audits[0].text)).toContain('verification이 해석함');
    expect(s.everything()).not.toContain(CODE);
  });

  it('request_id는 한 번만 쓸 수 있다', async () => {
    const s = setup();
    const id = await ask(s);
    expect((await s.service.resolve({ request_id: id, account_id: 'google' })).status).toBe(200);
    expect(await s.service.resolve({ request_id: id, account_id: 'google' })).toEqual({
      status: 404,
      body: { ok: false, error: 'unknown_request' },
    });
    expect(s.responses).toHaveLength(1);
  });

  it('모르는 request_id는 404', async () => {
    const s = setup();
    expect((await s.service.resolve({ request_id: 'nope', account_id: 'google' })).status).toBe(404);
  });

  it('잘못된 account_id는 400이고, 요청은 남겨 둬서 고쳐 보낼 수 있다', async () => {
    const s = setup();
    const id = await ask(s);
    expect(await s.service.resolve({ request_id: id, account_id: 'dropbox' })).toEqual({
      status: 400,
      body: { ok: false, error: 'unknown_account' },
    });
    expect(s.responses).toHaveLength(0);
    expect((await s.service.resolve({ request_id: id, account_id: 'notion' })).status).toBe(200);
  });

  it('account_id가 null이면 message와 함께 후보 버튼', async () => {
    const s = setup();
    const id = await ask(s);
    const r = await s.service.resolve({ request_id: id, account_id: null, message: '어느 서비스인지 <모르겠어요>' });
    expect(r.status).toBe(200);
    const sent = s.responses[0].body;
    expect(sent).toMatchObject({ response_type: 'ephemeral', replace_original: true });
    expect(sent.text).toContain('_verification: 어느 서비스인지 &lt;모르겠어요&gt;_');
    expect(buttonValues(sent)).toEqual(['google', 'github', 'notion']);
    expect(sent.text).not.toContain(CODE);
  });

  it('5분 안에 답이 없으면 후보 버튼으로 대신 답하고, 그 뒤의 답은 받지 않는다', async () => {
    vi.useFakeTimers();
    const s = setup();
    const id = await ask(s, '드롭박스');
    await vi.advanceTimersByTimeAsync(5 * 60_000 - 1);
    expect(s.responses).toHaveLength(0);
    await vi.advanceTimersByTimeAsync(1);
    expect(s.responses).toHaveLength(1);
    expect(s.responses[0].body.text).toContain(RESOLVE_TIMEOUT_NOTE);
    expect(buttonValues(s.responses[0].body)).toEqual(['google', 'github', 'notion']);
    expect((await s.service.resolve({ request_id: id, account_id: 'google' })).status).toBe(404);
  });
});

describe('POST /api/v1/otp/resolve', () => {
  function http(resolve = vi.fn(async () => ({ status: 200, body: { ok: true } })), rateLimitPerMin = 60) {
    const app = express();
    app.use('/api/v1/otp', otpResolveRouter({ apiKeys: [KEY], rateLimitPerMin, resolve }));
    return { app, resolve };
  }
  const body = { request_id: 'abc', account_id: 'google' };

  it('키가 없거나 틀리면 401', async () => {
    const { app, resolve } = http();
    expect((await request(app).post('/api/v1/otp/resolve').send(body)).status).toBe(401);
    expect(
      (await request(app).post('/api/v1/otp/resolve').set('Authorization', `Bearer ${'x'.repeat(64)}`).send(body)).status,
    ).toBe(401);
    expect(resolve).not.toHaveBeenCalled();
  });

  it('본문 형식을 검사한다 (message 300자 제한)', async () => {
    const { app, resolve } = http();
    const post = (b: unknown) => request(app).post('/api/v1/otp/resolve').set('Authorization', `Bearer ${KEY}`).send(b as object);
    expect((await post({ request_id: 'abc' })).status).toBe(400);
    expect((await post({ ...body, message: 'x'.repeat(301) })).status).toBe(400);
    expect((await post({ ...body, account_id: null, message: 'x'.repeat(300) })).status).toBe(200);
    expect(resolve).toHaveBeenCalledTimes(1);
  });

  it('키당 분당 횟수를 제한한다', async () => {
    const { app } = http(undefined, 2);
    const post = () => request(app).post('/api/v1/otp/resolve').set('Authorization', `Bearer ${KEY}`).send(body);
    expect((await post()).status).toBe(200);
    expect((await post()).status).toBe(200);
    expect((await post()).status).toBe(429);
  });

  it('buildServer: 중계 API 키가 아니라 OTP_RESOLVER_API_KEY로 인증한다', async () => {
    const RELAY = 'k'.repeat(64);
    const config = {
      slackBotToken: 'xoxb-test',
      slackSigningSecret: 'secret',
      apiKeys: [RELAY],
      channels: new Map(),
      port: 0,
      host: '127.0.0.1',
      rateLimitPerMin: 60,
      logLevel: 'error',
      appHome: '/tmp',
      githubRepo: 'meonjal/meonjaldan-bot',
      deployChannel: 'deploy',
      otp: {
        accounts: TEAM,
        allowedUsers: [],
        resolver: { webhookUrl: HOOK, apiKeys: [KEY], callbackUrl: CALLBACK },
      },
      mention: {},
    } as Config;
    const { http: server } = buildServer(config);
    const post = (key: string) =>
      request(server).post('/api/v1/otp/resolve').set('Authorization', `Bearer ${key}`).send(body);
    expect((await post(RELAY)).status).toBe(401);
    const ok = await post(KEY);
    expect(ok.status).toBe(404);
    expect(ok.body).toEqual({ ok: false, error: 'unknown_request' });
    // 중계 API는 그대로 중계 키로 동작한다
    expect((await request(server).get('/api/v1/channels').set('Authorization', `Bearer ${RELAY}`)).status).toBe(200);
  });
});
