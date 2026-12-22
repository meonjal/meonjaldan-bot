import { describe, expect, it } from 'vitest';
import { loadConfig, parseOtpAccounts, parseUserIds } from '../src/config';
import {
  accountLabel,
  auditMessage,
  canUseOtp,
  codeMessage,
  DENIED,
  NOT_CONFIGURED,
  type SlackUser,
} from '../src/features/otp';
import { acc, buttonValues, CODE, fakeOtp, MAIL, NEXT, TEAM } from './helpers/otpFake';
import { base32Decode, hotp, normalizeBase32, totp, totpNow } from '../src/otp/totp';

// RFC 6238 부록 B의 시드 (공개 테스트 값)
const SEED_SHA1 = Buffer.from('12345678901234567890');
const SEED_SHA256 = Buffer.from('12345678901234567890123456789012');
const SEED_SHA512 = Buffer.from('1234567890123456789012345678901234567890123456789012345678901234');
// SEED_SHA1을 base32로 쓴 값
const SEED_SHA1_B32 = 'GEZDGNBVGY3TQOJQGEZDGNBVGY3TQOJQ';

describe('RFC 6238 부록 B 테스트 벡터 (8자리)', () => {
  const vectors: [number, string, string, string][] = [
    // [Unix 초, SHA1, SHA256, SHA512]
    [59, '94287082', '46119246', '90693936'],
    [1111111109, '07081804', '68084774', '25091201'],
    [1111111111, '14050471', '67062674', '99943326'],
    [1234567890, '89005924', '91819424', '93441116'],
    [2000000000, '69279037', '90698825', '38618901'],
    [20000000000, '65353130', '77737706', '47863826'],
  ];
  it.each(vectors)('T=%i', (t, sha1, sha256, sha512) => {
    expect(totp(SEED_SHA1, t * 1000, { digits: 8 })).toBe(sha1);
    expect(totp(SEED_SHA256, t * 1000, { digits: 8, algorithm: 'sha256' })).toBe(sha256);
    expect(totp(SEED_SHA512, t * 1000, { digits: 8, algorithm: 'sha512' })).toBe(sha512);
  });

  it('기본값은 SHA1·30초·6자리 (8자리 값의 뒤 6자리)', () => {
    expect(totp(SEED_SHA1, 59_000)).toBe('287082');
    expect(totp(SEED_SHA1, 1111111109_000)).toBe('081804');
  });
});

describe('RFC 4226 부록 D HOTP', () => {
  it('카운터 0~9', () => {
    const expected = ['755224', '287082', '359152', '969429', '338314', '254676', '287922', '162583', '399871', '520489'];
    expect(expected.map((_, i) => hotp(SEED_SHA1, i))).toEqual(expected);
  });
});

describe('base32', () => {
  it('RFC 4648 테스트 벡터', () => {
    const cases: [string, string][] = [
      ['', ''],
      ['MY======', 'f'],
      ['MZXQ====', 'fo'],
      ['MZXW6===', 'foo'],
      ['MZXW6YQ=', 'foob'],
      ['MZXW6YTB', 'fooba'],
      ['MZXW6YTBOI======', 'foobar'],
    ];
    for (const [b32, plain] of cases) expect(base32Decode(b32).toString()).toBe(plain);
  });

  it('Google이 보여 주는 소문자·4자리 띄어쓰기 형식도 받는다', () => {
    const spaced = SEED_SHA1_B32.toLowerCase().replace(/(.{4})/g, '$1 ').trim();
    expect(normalizeBase32(spaced)).toBe(SEED_SHA1_B32);
    expect(base32Decode(spaced).equals(SEED_SHA1)).toBe(true);
    expect(base32Decode(`${SEED_SHA1_B32}\n`).equals(SEED_SHA1)).toBe(true);
  });

  it('base32가 아닌 문자는 거절하고, 오류에 입력값을 담지 않는다', () => {
    expect(() => base32Decode('ABC1')).toThrow(/base32/);
    try {
      base32Decode('SECRET01');
    } catch (err) {
      expect((err as Error).message).not.toContain('SECRET');
    }
  });
});

describe('totpNow', () => {
  const key = base32Decode(SEED_SHA1_B32);
  it('남은 시간과 다음 코드', () => {
    // 1111111109초 = 30초 구간의 29초째 → 1초 남음
    const n = totpNow(key, 1111111109_000);
    expect(n).toEqual({ code: '081804', remaining: 1, next: '050471' });
    expect(totpNow(key, 1111111110_000).code).toBe('050471');
    expect(totpNow(key, 1111111110_000).remaining).toBe(30);
    expect(totpNow(key, 1111111110_999).remaining).toBe(30);
  });
});


describe('OTP_ACCOUNTS 설정', () => {
  const SECRET = 'jbsw y3dp ehpk 3pxp jbsw y3dp ehpk 3pxp';

  it('새 형식: 식별자 → {account, service, secret, aliases}', () => {
    const list = parseOtpAccounts(
      JSON.stringify({
        google: { account: MAIL, service: 'Google', secret: SECRET },
        github: { account: ` ${MAIL} `, service: 'GitHub', secret: SEED_SHA1_B32, aliases: ['깃', ' 코드저장소 ', ''] },
      }),
    );
    expect(list.map(({ key, ...rest }) => rest)).toEqual([
      { name: 'google', account: MAIL, service: 'Google' },
      { name: 'github', account: MAIL, service: 'GitHub', aliases: ['깃', '코드저장소'] },
    ]);
    expect(list[0].key.equals(base32Decode('JBSWY3DPEHPK3PXPJBSWY3DPEHPK3PXP'))).toBe(true);
    expect(list[1].key.equals(SEED_SHA1)).toBe(true);
  });

  it('예전 형식 {"이름": "키"}도 그대로 쓰고, 두 형식을 섞어도 된다', () => {
    const list = parseOtpAccounts(JSON.stringify({ meonjaldan: SECRET, github: { service: 'GitHub', secret: SEED_SHA1_B32 } }));
    expect(list.map(({ key, ...rest }) => rest)).toEqual([{ name: 'meonjaldan' }, { name: 'github', service: 'GitHub' }]);
    expect(accountLabel(list[0])).toBe('meonjaldan');
    expect(accountLabel(list[1])).toBe('GitHub');
  });

  it('비어 있으면 계정이 없다', () => {
    expect(parseOtpAccounts(undefined)).toEqual([]);
    expect(parseOtpAccounts('  ')).toEqual([]);
    expect(parseOtpAccounts('{}')).toEqual([]);
  });

  it('잘못된 값은 거절하되, 오류 메시지에 비밀키를 담지 않는다', () => {
    const bad: string[] = [
      `{"team": "${SEED_SHA1_B32}"`, // JSON 깨짐
      `["${SEED_SHA1_B32}"]`,
      `{"team": "${SEED_SHA1_B32}01"}`, // base32 아님
      '{"team": "GEZDGNBV"}', // 너무 짧음
      '{"team": 123}',
      `{"a b": "${SEED_SHA1_B32}"}`,
      `{"Team": "${SEED_SHA1_B32}", "team": "${SEED_SHA1_B32}"}`,
      `{"g": {"service": "Google"}}`, // secret 없음
      `{"g": {"secrat": "${SEED_SHA1_B32}"}}`, // 오타
      `{"g": {"secret": "${SEED_SHA1_B32}", "service": 1}}`,
      `{"g": {"secret": "${SEED_SHA1_B32}", "aliases": "구글"}}`,
      `{"g": {"secret": "${SEED_SHA1_B32}01", "account": "${MAIL}"}}`,
    ];
    for (const raw of bad) {
      let message = '';
      try {
        parseOtpAccounts(raw);
      } catch (err) {
        message = (err as Error).message;
      }
      expect(message, raw).toMatch(/OTP_ACCOUNTS/);
      expect(message, raw).not.toContain('GEZDGNBV');
    }
  });

  it('OTP_ALLOWED_USERS는 Slack 사용자 ID 목록', () => {
    expect(parseUserIds(' U012ABC, W0XYZ12 ,', 'OTP_ALLOWED_USERS')).toEqual(['U012ABC', 'W0XYZ12']);
    expect(parseUserIds('', 'OTP_ALLOWED_USERS')).toEqual([]);
    expect(() => parseUserIds('kkardy', 'OTP_ALLOWED_USERS')).toThrow(/OTP_ALLOWED_USERS/);
  });

  const base = { SLACK_BOT_TOKEN: 'xoxb-1', SLACK_SIGNING_SECRET: 's', RELAY_API_KEYS: 'k'.repeat(64) };
  const ACCOUNTS = `{"team": "${SEED_SHA1_B32}"}`;

  it('loadConfig: OTP_ACCOUNTS가 없으면 otp는 꺼진다', () => {
    expect(loadConfig(base).otp).toBeUndefined();
    const c = loadConfig({ ...base, OTP_ACCOUNTS: ACCOUNTS, OTP_ALLOWED_USERS: 'U012ABC', OTP_LOG_CHANNEL: ' #otp-log ' });
    expect(c.otp?.accounts.map((a) => a.name)).toEqual(['team']);
    expect(c.otp?.allowedUsers).toEqual(['U012ABC']);
    expect(c.otp?.logChannel).toBe('#otp-log');
    expect(c.otp?.resolver).toBeUndefined();
  });

  it('loadConfig: verification 웹훅은 URL과 키를 함께 넣어야 켜진다', () => {
    const KEY = 'r'.repeat(64);
    const c = loadConfig({
      ...base,
      OTP_ACCOUNTS: ACCOUNTS,
      OTP_RESOLVER_WEBHOOK_URL: 'https://orca.example/hooks/verification',
      OTP_RESOLVER_API_KEY: KEY,
    });
    expect(c.otp?.resolver).toEqual({
      webhookUrl: 'https://orca.example/hooks/verification',
      apiKeys: [KEY],
      callbackUrl: 'https://meonjaldan-bot.kkardy.dev/api/v1/otp/resolve',
    });
    const custom = loadConfig({
      ...base,
      OTP_ACCOUNTS: ACCOUNTS,
      OTP_RESOLVER_WEBHOOK_URL: 'https://orca.example/h',
      OTP_RESOLVER_API_KEY: KEY,
      PUBLIC_URL: 'https://bot.example/',
    });
    expect(custom.otp?.resolver?.callbackUrl).toBe('https://bot.example/api/v1/otp/resolve');
    // 빈 값은 꺼짐
    expect(loadConfig({ ...base, OTP_ACCOUNTS: ACCOUNTS, OTP_RESOLVER_WEBHOOK_URL: '', OTP_RESOLVER_API_KEY: '', PUBLIC_URL: '' }).otp?.resolver).toBeUndefined();
    expect(() => loadConfig({ ...base, OTP_ACCOUNTS: ACCOUNTS, OTP_RESOLVER_WEBHOOK_URL: 'https://orca.example/h' })).toThrow(/둘 다/);
    expect(() => loadConfig({ ...base, OTP_ACCOUNTS: ACCOUNTS, OTP_RESOLVER_API_KEY: KEY })).toThrow(/둘 다/);
    expect(() =>
      loadConfig({ ...base, OTP_ACCOUNTS: ACCOUNTS, OTP_RESOLVER_WEBHOOK_URL: 'https://orca.example/h', OTP_RESOLVER_API_KEY: 'short' }),
    ).toThrow(/OTP_RESOLVER_API_KEY/);
  });
});

describe('권한', () => {
  const T = 'T0TEAM';
  const member: SlackUser = { team_id: T };
  const base = { userId: 'U1', allowedUsers: [] as string[], commandTeamId: T, workspaceTeamId: T };

  it('OTP_ALLOWED_USERS가 있으면 목록에 있는 사람만', () => {
    expect(canUseOtp({ userId: 'U1', allowedUsers: ['U1', 'U2'] })).toBe(true);
    expect(canUseOtp({ userId: 'U3', allowedUsers: ['U1', 'U2'] })).toBe(false);
  });
  it('비어 있으면 워크스페이스 멤버 누구나', () => {
    expect(canUseOtp({ ...base, user: member })).toBe(true);
  });
  it('봇·게스트·탈퇴·다른 조직·정보 없음은 거절', () => {
    for (const extra of [
      { is_bot: true },
      { is_app_user: true },
      { is_restricted: true },
      { is_ultra_restricted: true },
      { deleted: true },
      { is_stranger: true },
      { team_id: 'T0OTHER' },
    ]) {
      expect(canUseOtp({ ...base, user: { ...member, ...extra } }), JSON.stringify(extra)).toBe(false);
    }
    expect(canUseOtp({ ...base, user: undefined })).toBe(false);
    expect(canUseOtp({ ...base, commandTeamId: 'T0OTHER', user: member })).toBe(false);
    expect(canUseOtp({ ...base, workspaceTeamId: undefined, user: member })).toBe(false);
  });
});

describe('메시지', () => {
  const google = acc('google', 'Google');
  it('이메일과 서비스를 함께 보여 준다', () => {
    const t = codeMessage(google, { code: '123456', remaining: 6, next: '654321' });
    expect(t).toContain(`*${MAIL} · Google* 인증 코드`);
    expect(t).toContain('`123456`');
    expect(t).toContain('6초 남음');
    expect(t).not.toContain('654321');
  });
  it('5초 이하면 다음 코드도', () => {
    expect(codeMessage(google, { code: '123456', remaining: 5, next: '654321' })).toContain('`654321`');
  });
  it('감사 기록에는 사람·식별자·이메일·서비스·시각만', () => {
    const t = auditMessage('U1', google, new Date('2026-12-14T00:00:00Z'));
    expect(t).toContain('<@U1>');
    expect(t).toContain(`*google* (${MAIL} · Google)`);
    expect(t).not.toMatch(/`\d{6}`/);
    expect(t).not.toContain('verification');
    expect(auditMessage('U1', google, new Date(), 'verification')).toContain('verification이 해석함');
  });
});

describe('/otp 명령', () => {
  const one = [acc('google', 'Google')];

  it('설정이 없으면 안내만', async () => {
    const f = fakeOtp(undefined);
    expect(await f.run('')).toEqual([{ response_type: 'ephemeral', text: NOT_CONFIGURED }]);
  });

  it('계정이 하나면 바로 코드. 본인에게만 보이고, 로그·감사 기록에는 코드가 없다', async () => {
    const f = fakeOtp({ accounts: one, allowedUsers: [], logChannel: 'C0LOG1234' });
    const replies = await f.run('');
    expect(replies).toHaveLength(1);
    expect(replies[0].response_type).toBe('ephemeral');
    expect(replies[0].text).toContain(`*${MAIL} · Google* 인증 코드`);
    expect(replies[0].text).toContain(`\`${CODE}\``);
    expect(replies[0].text).toContain(`\`${NEXT}\``);
    expect(replies[0].text).not.toContain('이해했어요'); // 인자 없이 고른 경우
    expect(f.audits).toHaveLength(1);
    expect(f.audits[0].channel).toBe('C0LOG1234');
    expect(String(f.audits[0].text)).toContain(`*google* (${MAIL} · Google)`);
    for (const secret of [CODE, NEXT, 'GEZDGNBV', '12345678901234567890']) expect(f.everything()).not.toContain(secret);
  });

  it('여럿이면 서비스별 버튼 목록. 누르면 본인에게만 코드', async () => {
    const f = fakeOtp({ accounts: TEAM, allowedUsers: [] });
    const [list] = await f.run('');
    expect(list.response_type).toBe('ephemeral');
    expect(buttonValues(list)).toEqual(['google', 'github', 'notion']);
    expect(list.text).not.toContain(CODE);
    const [code] = await f.click('github');
    expect(code).toMatchObject({ response_type: 'ephemeral', replace_original: false });
    expect(code.text).toContain(`*${MAIL} · GitHub* 인증 코드`);
    expect((await f.click('gone'))[0].text).toMatch(/더 이상 없어요/);
  });

  it('입력으로 하나가 정해지면 무엇으로 이해했는지 함께 보여 준다', async () => {
    const f = fakeOtp({ accounts: TEAM, allowedUsers: [] });
    const [r] = await f.run('먼잘단 지메일 로그인 코드 줘');
    expect(r.text).toContain(`_${MAIL} · Google로 이해했어요_`);
    expect(r.text).toContain(`\`${CODE}\``);
  });

  it('이메일만 주면(서비스 여럿) 후보 버튼과 명령 예시', async () => {
    const f = fakeOtp({ accounts: TEAM, allowedUsers: [] });
    const [r] = await f.run(`<mailto:${MAIL}|${MAIL}>`);
    expect(r.text).toContain(`\`${MAIL}\`에 맞는 계정이 3개예요`);
    expect(r.text).toContain('`/otp github`');
    expect(r.text).toContain('/otp meonjaldan@gmail.com google');
    expect(buttonValues(r)).toEqual(['google', 'github', 'notion']);
    expect(r.text).not.toContain(CODE);
  });

  it('하나도 안 맞으면 전체 목록 버튼', async () => {
    const f = fakeOtp({ accounts: TEAM, allowedUsers: [] });
    // Slack은 사용자가 친 < > 를 &lt; &gt; 로 보낸다. 되돌려 비교하고, 보여 줄 때는 다시 이스케이프한다.
    const [r] = await f.run('&lt;드롭박스&gt;');
    expect(r.text).toContain('`&lt;드롭박스&gt;`에 맞는 계정이 없어요');
    expect(r.text).not.toContain('<드롭박스>');
    expect(buttonValues(r)).toEqual(['google', 'github', 'notion']);
  });

  it('허용되지 않은 사용자는 명령·버튼 모두 거절', async () => {
    const f = fakeOtp({ accounts: TEAM, allowedUsers: ['U2'] });
    expect(await f.run('google', 'U1')).toEqual([{ response_type: 'ephemeral', text: DENIED }]);
    expect((await f.click('google', 'U1'))[0].text).toBe(DENIED);
    const guest = fakeOtp({ accounts: one, allowedUsers: [] }, { user: { team_id: 'T0TEAM', is_restricted: true } });
    expect(await guest.run('')).toEqual([{ response_type: 'ephemeral', text: DENIED }]);
  });

  it('기록 채널에 못 쓰면 코드를 주지 않는다', async () => {
    const f = fakeOtp({ accounts: one, allowedUsers: [], logChannel: 'C0LOG1234' }, { postOk: false });
    const [r] = await f.run('');
    expect(r.response_type).toBe('ephemeral');
    expect(r.text).toContain('기록을 남길 수 없어서');
    expect(r.text).not.toContain(CODE);
  });
});
