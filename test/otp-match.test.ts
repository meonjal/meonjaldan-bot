import { describe, expect, it } from 'vitest';
import { scoreAccounts, selectAccount, tokenize, unwrapSlackText } from '../src/otp/match';
import { acc, MAIL, TEAM } from './helpers/otpFake';

const pick = (accounts: Parameters<typeof selectAccount>[0], text: string) => {
  const s = selectAccount(accounts, text);
  if (s.kind === 'code') return s.account.name;
  if (s.kind === 'candidates') return s.accounts.map((a) => a.name);
  return s.kind;
};

describe('입력 정리', () => {
  it('Slack 링크 형식을 푼다', () => {
    expect(unwrapSlackText(`<mailto:${MAIL}|${MAIL}>`)).toBe(MAIL);
    expect(unwrapSlackText(`<mailto:${MAIL}>`)).toBe(MAIL);
    expect(unwrapSlackText('<https://github.com|github.com> 코드')).toBe('github.com 코드');
    expect(unwrapSlackText('&lt;x&gt; &amp;')).toBe('<x> &');
  });
  it('소문자로 바꾸고 문장부호·군더더기 말을 뺀다', () => {
    expect(tokenize('먼잘단 지메일 로그인 코드 줘!!')).toEqual(['먼잘단', '지메일']);
    expect(tokenize('GitHub 2FA 코드 주세요?')).toEqual(['github']);
    expect(tokenize(`<mailto:${MAIL}|${MAIL}>, 구글`)).toEqual([MAIL, '구글']);
    expect(tokenize('otp 코드 좀')).toEqual([]);
  });
});

describe('자유 입력 해석 (규칙)', () => {
  it('오너가 든 예시', () => {
    expect(pick(TEAM, '구글')).toBe('google');
    expect(pick(TEAM, '먼잘단 지메일 로그인 코드 줘')).toBe('google');
    expect(pick(TEAM, '깃허브 2fa')).toBe('github');
    expect(pick(TEAM, `${MAIL} google`)).toBe('google');
    expect(pick(TEAM, `<mailto:${MAIL}|${MAIL}> 노션`)).toBe('notion');
  });

  it('식별자·서비스 이름·내장 별칭, 대소문자 무시', () => {
    expect(pick(TEAM, 'GITHUB')).toBe('github');
    expect(pick(TEAM, 'Notion')).toBe('notion');
    expect(pick(TEAM, 'gmail')).toBe('google');
    expect(pick(TEAM, '깃헙')).toBe('github');
  });

  it('조사·붙여 쓴 말도 맞춘다', () => {
    expect(pick(TEAM, '노션으로 로그인할 코드')).toBe('notion');
    expect(pick(TEAM, '깃허브의 otp')).toBe('github');
    expect(pick(TEAM, '깃허브2fa')).toBe('github');
    expect(pick(TEAM, '먼잘단지메일')).toBe('google');
  });

  it('OTP_ACCOUNTS의 aliases', () => {
    const accounts = [...TEAM, acc('figma', 'Figma', MAIL, ['디자인툴'])];
    expect(pick(accounts, '디자인툴 코드')).toBe('figma');
    expect(pick(accounts, '피그마')).toBe('figma'); // 내장 별칭
  });

  it('이메일만 주면 그 이메일의 서비스가 후보가 된다', () => {
    expect(pick(TEAM, MAIL)).toEqual(['google', 'github', 'notion']);
    expect(pick(TEAM, `<mailto:${MAIL}|${MAIL}>`)).toEqual(['google', 'github', 'notion']);
    expect(pick(TEAM, 'meonjaldan')).toEqual(['google', 'github', 'notion']); // 이메일 @ 앞부분
  });

  it('이메일이 여럿이면 이메일로 좁힌다', () => {
    const accounts = [...TEAM, acc('google2', 'Google', 'design@gmail.com')];
    expect(pick(accounts, '구글')).toEqual(['google', 'google2']);
    expect(pick(accounts, 'design@gmail.com 구글')).toBe('google2');
    expect(pick(accounts, `${MAIL} 구글`)).toBe('google');
  });

  it('애매한 입력은 후보 (동점)', () => {
    expect(pick(TEAM, '구글 깃허브')).toEqual(['google', 'github']);
  });

  it('하나도 안 맞으면 unknown, 군더더기만 있으면 인자가 없는 것과 같다', () => {
    expect(pick(TEAM, '드롭박스')).toBe('unknown');
    expect(pick(TEAM, '먼잘단')).toBe('unknown');
    expect(pick(TEAM, 'otp 코드 줘')).toBe('list');
    expect(pick([TEAM[0]], 'otp 코드 줘')).toBe('google');
    expect(selectAccount([TEAM[0]], '')).toMatchObject({ kind: 'code', via: 'none' });
    expect(selectAccount([TEAM[0]], '구글')).toMatchObject({ kind: 'code', via: 'rule' });
  });

  it('예전 형식(식별자만)도 식별자나 이메일 @ 앞부분으로 찾는다', () => {
    const legacy = [acc('meonjaldan', undefined, '')];
    expect(pick(legacy, 'meonjaldan')).toBe('meonjaldan');
    expect(pick(legacy, MAIL)).toBe('meonjaldan');
    expect(pick([...legacy, acc('github', 'GitHub', '')], MAIL)).toBe('meonjaldan');
  });

  it('점수는 계정 순서대로', () => {
    expect(scoreAccounts(TEAM, `${MAIL} 깃허브`).map((s) => s.score)).toEqual([10, 18, 10]);
  });
});
