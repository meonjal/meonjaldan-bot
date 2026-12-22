import type { OtpAccount } from '../config';

/**
 * /otp 뒤에 오는 말을 정해진 형식 없이 해석해 계정을 고른다 (외부 호출 없음).
 *
 *   /otp 구글 · /otp 먼잘단 지메일 로그인 코드 줘 · /otp meonjaldan@gmail.com github · /otp 깃허브 2fa
 *
 * 입력을 소문자로 바꾸고 Slack 링크(<mailto:…|…>)·문장부호를 걷어 낸 뒤 낱말로 나눈다.
 * "코드·줘·로그인·otp" 같은 군더더기는 버리고, 남은 낱말마다 각 계정의 식별자·이메일·서비스 이름·
 * 별칭(내장 + OTP_ACCOUNTS의 aliases)과 맞춰 점수를 더한다. 최고 점수가 하나면 그 계정,
 * 동점이면 후보, 아무것도 안 맞으면 없음. 정하지 못한 입력은 verification 봇에게 넘길 수 있다(resolver.ts).
 */

/** 흔한 서비스의 한국어·영어 이름. 서비스 이름(또는 식별자)이 이 중 하나면 나머지도 별칭으로 쓴다. */
export const BUILTIN_ALIASES: readonly (readonly string[])[] = [
  ['google', '구글', 'gmail', '지메일', 'g메일', '구글계정', 'youtube', '유튜브'],
  ['github', '깃허브', '깃헙', '깃허브닷컴'],
  ['notion', '노션'],
  ['slack', '슬랙'],
  ['figma', '피그마'],
  ['apple', '애플', 'icloud', '아이클라우드', 'appleid', '애플아이디'],
  ['microsoft', '마이크로소프트', 'ms', 'outlook', '아웃룩'],
  ['discord', '디스코드'],
  ['aws', '아마존웹서비스', 'amazon', '아마존'],
  ['vercel', '버셀'],
  ['cloudflare', '클라우드플레어'],
  ['kakao', '카카오'],
  ['naver', '네이버'],
  ['instagram', '인스타', '인스타그램'],
  ['facebook', '페이스북', 'meta', '메타'],
  ['twitter', '트위터', 'x'],
  ['linear', '리니어'],
  ['atlassian', '아틀라시안', 'jira', '지라', 'confluence', '컨플루언스'],
  ['openai', '오픈ai', 'chatgpt', '챗gpt', '챗지피티'],
  ['anthropic', '앤트로픽', 'claude', '클로드'],
  ['canva', '캔바'],
  ['dropbox', '드롭박스'],
];

/** 계정을 고르는 데 의미 없는 말 */
const FILLER = new Set(
  [
    '코드', '코드좀', '줘', '줘요', '좀', '주세요', '주라', '줄래', '알려줘', '알려주세요', '보여줘', '부탁', '부탁해',
    '부탁해요', '해줘', '필요해', '필요해요', '필요', '받기', '받을래', '받고', '싶어', '싶어요', '주실래요',
    '로그인', '로그인용', '인증', '인증번호', '인증코드', '번호', '2단계', '2차', '보안', '보안코드', '일회용',
    '계정', '계정의', '거', '것', '꺼', '용', '지금', '빨리', '얼른', '제발', '플리즈', '오티피',
    'otp', 'totp', '2fa', 'mfa', 'code', 'codes', 'login', 'log', 'in', 'signin', 'please', 'pls', 'plz',
    'give', 'get', 'me', 'my', 'the', 'for', 'a', 'an', 'to', 'of', 'account', 'auth', 'verification',
  ].map((s) => s.toLowerCase()),
);

/** 낱말 끝에 붙는 조사. 한 번만 떼어 본다. */
const PARTICLES = ['으로', '에서', '에게', '이랑', '하고', '한테', '로', '의', '에', '을', '를', '이', '가', '은', '는', '도', '랑', '용', '꺼', '거'];

const W = { id: 10, email: 10, service: 8, alias: 8, partial: 6, local: 3 } as const;

/** Slack이 바꿔 보내는 링크를 푼다: <mailto:a@b|a@b> → a@b, <https://x|x> → x */
export function unwrapSlackText(text: string): string {
  return text
    .replace(/<mailto:([^|>]+)(?:\|[^>]*)?>/gi, '$1')
    .replace(/<[^|>]+\|([^>]*)>/g, '$1')
    .replace(/<([^|>]+)>/g, '$1')
    .replace(/&lt;/g, '<')
    .replace(/&gt;/g, '>')
    .replace(/&amp;/g, '&');
}

/** 비교용 정규화: 소문자, 공백 하나로 */
const low = (s: string) => s.normalize('NFC').toLowerCase().trim();
/** 공백·기호를 뺀 모양 ("Google Workspace" → "googleworkspace") */
const compact = (s: string) => low(s).replace(/[^\p{L}\p{N}@.]/gu, '');

/** 입력을 낱말로 나눈다. 이메일의 @ . 은 남기고 나머지 문장부호는 공백으로. 군더더기는 뺀다. */
export function tokenize(text: string): string[] {
  return low(unwrapSlackText(text))
    .replace(/[^\p{L}\p{N}@._+-]+/gu, ' ')
    .split(' ')
    .map((t) => t.replace(/^[._+-]+|[._+-]+$/g, ''))
    .filter((t) => t && !FILLER.has(t));
}

const isEmail = (s: string) => /^[^@\s]+@[^@\s]+\.[^@\s]+$/.test(s);

interface Terms {
  ids: Set<string>;
  emails: Set<string>;
  locals: Set<string>;
  services: Set<string>;
  aliases: Set<string>;
}

function termsOf(a: OtpAccount): Terms {
  const ids = new Set([compact(a.name)]);
  const emails = new Set<string>();
  const locals = new Set<string>();
  if (a.account) {
    emails.add(low(a.account));
    if (a.account.includes('@')) locals.add(compact(a.account.split('@')[0]));
  }
  const services = new Set<string>();
  if (a.service) {
    services.add(compact(a.service));
    for (const w of low(a.service).split(/\s+/)) if (w) services.add(compact(w));
  }
  const aliases = new Set((a.aliases ?? []).map(compact).filter(Boolean));
  // 서비스 이름이나 식별자가 내장 목록에 있으면 그 줄의 이름들을 모두 별칭으로 쓴다.
  const keys = [...services, ...ids];
  for (const row of BUILTIN_ALIASES) {
    if (row.some((n) => keys.includes(compact(n)))) for (const n of row) aliases.add(compact(n));
  }
  return { ids, emails, locals, services, aliases };
}

/** 낱말 하나가 이 계정을 얼마나 가리키는지 (0이면 무관) */
function tokenScore(t: Terms, token: string): number {
  const variants = [token];
  for (const p of PARTICLES) if (token.length > p.length && token.endsWith(p)) variants.push(token.slice(0, -p.length));
  let best = 0;
  for (const raw of variants) {
    const v = compact(raw);
    if (!v) continue;
    if (isEmail(raw)) {
      if (t.emails.has(raw)) best = Math.max(best, W.email);
      // 이메일의 @ 앞부분이 식별자와 같으면 (예전 형식 {"meonjaldan": "키"}) 약하게 맞춘다.
      const local = compact(raw.split('@')[0]);
      if (t.ids.has(local) || t.locals.has(local)) best = Math.max(best, W.local);
      continue;
    }
    if (t.ids.has(v)) best = Math.max(best, W.id);
    if (t.services.has(v)) best = Math.max(best, W.service);
    if (t.aliases.has(v)) best = Math.max(best, W.alias);
    if (t.locals.has(v)) best = Math.max(best, W.local);
  }
  if (best > 0) return best;
  // 붙여 쓴 말 ("깃허브2fa", "먼잘단지메일")은 이름이 낱말 안에 들어 있으면 약하게 맞춘다.
  const v = compact(token);
  const names = [...t.ids, ...t.services, ...t.aliases];
  const long = (n: string) => n.length >= (/^[a-z0-9]+$/.test(n) ? 4 : 2);
  return names.some((n) => long(n) && v.includes(n)) ? W.partial : 0;
}

export interface Scored {
  account: OtpAccount;
  score: number;
}

/** 계정마다 점수 (입력 순서 유지) */
export function scoreAccounts(accounts: readonly OtpAccount[], text: string): Scored[] {
  const tokens = tokenize(text);
  return accounts.map((account) => {
    const terms = termsOf(account);
    return { account, score: tokens.reduce((sum, tok) => sum + tokenScore(terms, tok), 0) };
  });
}

export type Via = 'none' | 'rule' | 'verification';

export type Selection =
  /** via: 어떻게 골랐는지 (none: 인자 없이 계정이 하나, rule: 규칙, verification: Orca verification 봇) */
  | { kind: 'code'; account: OtpAccount; via: Via }
  /** 인자 없이 계정이 여럿 */
  | { kind: 'list' }
  /** 맞는 계정이 여럿 (동점) */
  | { kind: 'candidates'; query: string; accounts: OtpAccount[] }
  /** 맞는 계정이 없음 */
  | { kind: 'unknown'; query: string };

/** 규칙만으로 고른다 */
export function selectAccount(accounts: readonly OtpAccount[], text: string | undefined): Selection {
  const query = unwrapSlackText(text ?? '').trim();
  if (query === '' || tokenize(query).length === 0) {
    // "/otp 코드 줘"처럼 군더더기만 있으면 인자가 없는 것과 같다.
    return accounts.length === 1 ? { kind: 'code', account: accounts[0], via: 'none' } : { kind: 'list' };
  }
  const scored = scoreAccounts(accounts, query);
  const best = Math.max(0, ...scored.map((s) => s.score));
  if (best === 0) return { kind: 'unknown', query };
  const tops = scored.filter((s) => s.score === best).map((s) => s.account);
  if (tops.length === 1) return { kind: 'code', account: tops[0], via: 'rule' };
  return { kind: 'candidates', query, accounts: tops };
}
