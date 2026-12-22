import type { App, BlockAction, ButtonAction } from '@slack/bolt';
import type { Config, OtpAccount } from '../config';
import { selectAccount, type Via } from '../otp/match';
import {
  callWebhook,
  type PendingRequest,
  PendingRequests,
  RESOLVE_TTL_MS,
  type ResolveInput,
  type ResolveResult,
  type Unresolved,
  webhookBody,
} from '../otp/resolver';
import { type TotpNow, totpNow } from '../otp/totp';
import { slackChannelLookup } from '../relay/poster';
import { resolveChannel } from '../relay/router';

/**
 * 공용 계정의 서비스별 2단계 인증 코드(TOTP 6자리)를 Slack에서 바로 받는다.
 * 팀 공용 이메일 하나로 Google·GitHub·Notion 등에 가입하고, 서비스마다 MFA를 따로 갖는다.
 *
 *   /otp                         계정이 하나면 그 코드, 여럿이면 서비스별 버튼 목록
 *   /otp <아무 말>               "구글", "먼잘단 지메일 로그인 코드 줘", "meonjaldan@gmail.com github"처럼
 *                                정해진 형식 없이 써도 알아서 해석한다 (otp/match.ts).
 *                                하나로 정해지면 코드, 애매하면 후보 버튼, 하나도 안 맞으면 전체 목록 버튼.
 *                                OTP_RESOLVER_WEBHOOK_URL이 있으면 애매한 입력을 Orca verification 봇에게
 *                                넘기고, 답(POST /api/v1/otp/resolve)이 오면 코드를 보낸다 (otp/resolver.ts).
 *
 * - 비밀키는 맥 미니 .env의 OTP_ACCOUNTS에만 있고, 코드는 서버에서 RFC 6238(SHA1, 30초, 6자리)로 계산한다.
 * - 답은 항상 본인에게만 보인다(ephemeral). 남은 시간이 5초 이하면 다음 코드도 함께 보여 준다.
 * - OTP_ALLOWED_USERS가 있으면 그 사람만, 없으면 이 워크스페이스 멤버(봇·게스트 제외) 누구나 쓸 수 있다.
 * - OTP_LOG_CHANNEL이 있으면 누가·언제·어느 계정 코드를 받았는지 남긴다. 기록을 못 남기면 코드를 주지 않는다.
 * - 코드와 비밀키는 어떤 로그에도 남기지 않는다.
 */

const PERSONA = { username: '먼잘단 OTP', icon_emoji: ':key:' };
/** 남은 시간이 이 초 이하면 다음 코드도 보여 준다 */
export const SHOW_NEXT_UNDER = 5;
/** 목록 버튼의 action_id 앞부분. 뒤에 식별자를 붙여 메시지 안에서 겹치지 않게 한다. */
export const BUTTON_ACTION = 'otp_code';
const MAX_BUTTONS = 25; // actions 블록 하나에 들어가는 최대 개수

const esc = (s: string) => s.replace(/&/g, '&amp;').replace(/</g, '&lt;').replace(/>/g, '&gt;');

/** "meonjaldan@gmail.com · Google". 이메일·서비스가 없는 예전 형식은 식별자 */
export function accountLabel(a: OtpAccount): string {
  return [a.account, a.service].filter(Boolean).join(' · ') || a.name;
}

// ------------------------------------------------------------------ 계정 고르기 (해석은 otp/match.ts)

/** 버튼 값(식별자)으로 계정을 찾는다 */
export function accountById(accounts: readonly OtpAccount[], id: string | undefined): OtpAccount | undefined {
  return id ? accounts.find((a) => a.name === id) : undefined;
}

// ------------------------------------------------------------------ 권한

/** users.info에서 쓰는 값만 */
export interface SlackUser {
  team_id?: string;
  deleted?: boolean;
  is_bot?: boolean;
  is_app_user?: boolean;
  /** 멀티 채널 게스트 */
  is_restricted?: boolean;
  /** 싱글 채널 게스트 */
  is_ultra_restricted?: boolean;
  /** Slack Connect로 들어온 다른 조직 사람 */
  is_stranger?: boolean;
}

export interface AccessCheck {
  userId: string;
  /** OTP_ALLOWED_USERS. 비어 있으면 워크스페이스 멤버 누구나 */
  allowedUsers: readonly string[];
  /** 명령이 들어온 워크스페이스 */
  commandTeamId?: string;
  /** 봇이 설치된 워크스페이스 (auth.test) */
  workspaceTeamId?: string;
  /** users.info 결과. 못 받았으면 undefined (그러면 거절) */
  user?: SlackUser;
}

export function canUseOtp(c: AccessCheck): boolean {
  if (c.allowedUsers.length > 0) return c.allowedUsers.includes(c.userId);
  const u = c.user;
  if (!u || !c.workspaceTeamId) return false;
  if (c.commandTeamId !== c.workspaceTeamId || u.team_id !== c.workspaceTeamId) return false;
  return !u.deleted && !u.is_bot && !u.is_app_user && !u.is_restricted && !u.is_ultra_restricted && !u.is_stranger;
}

// ------------------------------------------------------------------ 메시지

type Block = Record<string, unknown>;
export interface Reply {
  text: string;
  blocks?: Block[];
}

/** 무엇으로 해석했는지 (인자 없이 고른 경우는 표시하지 않는다) */
export function interpretedLine(a: OtpAccount, via: Via): string | undefined {
  if (via === 'none') return undefined;
  return `_${esc(accountLabel(a))}로 이해했어요${via === 'verification' ? ' (verification 해석)' : ''}_`;
}

export function codeMessage(a: OtpAccount, now: TotpNow, note?: string): string {
  const lines = [`:key: *${esc(accountLabel(a))}* 인증 코드`, `\`${now.code}\`  ·  ${now.remaining}초 남음`];
  if (note) lines.unshift(note);
  if (now.remaining <= SHOW_NEXT_UNDER) {
    lines.push(`곧 바뀌어요. 다음 코드: \`${now.next}\` (${now.remaining}초 뒤부터 30초)`);
  }
  lines.push('_본인에게만 보이는 메시지예요. 코드를 채널이나 다른 곳에 붙여 넣지 마세요._');
  return lines.join('\n');
}

/** 계정마다 "• 이메일 · 서비스 — `/otp 식별자`" */
export function accountLines(accounts: readonly OtpAccount[]): string {
  return accounts.map((a) => `• ${esc(accountLabel(a))} — \`/otp ${esc(a.name)}\``).join('\n');
}

function buttonText(a: OtpAccount, accounts: readonly OtpAccount[]): string {
  // 이메일이 하나뿐이면 서비스 이름만으로 충분하다.
  const emails = new Set(accounts.map((x) => x.account).filter(Boolean));
  const t = emails.size <= 1 ? (a.service ?? accountLabel(a)) : accountLabel(a);
  return t.length > 75 ? `${t.slice(0, 74)}…` : t;
}

/** 목록 + 서비스별 버튼 (누르면 본인에게만 코드) */
export function pickerReply(head: string, accounts: readonly OtpAccount[]): Reply {
  const body = `${head}\n${accountLines(accounts)}`;
  const tip = accounts.some((a) => a.account && a.service)
    ? '\n`/otp 이메일 서비스`(예: `/otp meonjaldan@gmail.com google`)처럼 함께 써도 돼요.'
    : '';
  const shown = accounts.slice(0, MAX_BUTTONS);
  return {
    text: body + tip,
    blocks: [
      { type: 'section', text: { type: 'mrkdwn', text: body + tip } },
      {
        type: 'actions',
        elements: shown.map((a) => ({
          type: 'button',
          action_id: `${BUTTON_ACTION}:${a.name}`,
          text: { type: 'plain_text', text: buttonText(a, accounts) },
          value: a.name,
        })),
      },
      { type: 'context', elements: [{ type: 'mrkdwn', text: '버튼을 누르면 그 서비스의 코드를 본인에게만 보여 줘요.' }] },
    ],
  };
}

export function listReply(accounts: readonly OtpAccount[]): Reply {
  return pickerReply(':key: 어느 서비스의 코드가 필요한가요?', accounts);
}

export function candidatesReply(query: string, accounts: readonly OtpAccount[]): Reply {
  return pickerReply(`:key: \`${esc(query)}\`에 맞는 계정이 ${accounts.length}개예요. 하나를 골라 주세요.`, accounts);
}

export function unknownReply(query: string, accounts: readonly OtpAccount[]): Reply {
  return pickerReply(`\`${esc(query)}\`에 맞는 계정이 없어요. 쓸 수 있는 계정:`, accounts);
}

export function auditMessage(userId: string, a: OtpAccount, at: Date, via: Via = 'none'): string {
  const sec = Math.floor(at.getTime() / 1000);
  const label = accountLabel(a);
  const what = label === a.name ? `*${esc(a.name)}*` : `*${esc(a.name)}* (${esc(label)})`;
  const by = via === 'verification' ? ' · verification이 해석함' : '';
  return `:key: <@${userId}> 님이 ${what} 인증 코드를 받았어요${by} (<!date^${sec}^{date_short_pretty} {time_secs}|${at.toISOString()}>)`;
}

/** 정하지 못한 규칙 결과를 버튼 목록으로. note가 있으면 맨 위에 덧붙인다. */
export function fallbackReply(sel: Unresolved, accounts: readonly OtpAccount[], note?: string): Reply {
  const r = sel.kind === 'candidates' ? candidatesReply(sel.query, sel.accounts) : unknownReply(sel.query, accounts);
  if (!note) return r;
  const blocks = r.blocks ? [{ type: 'section', text: { type: 'mrkdwn', text: note } }, ...r.blocks] : undefined;
  return { text: `${note}\n${r.text}`, blocks };
}

export const RESOLVING = ':mag: 무슨 계정인지 알아보는 중이에요…';
export const RESOLVE_TIMEOUT_NOTE = '_무슨 계정인지 알아내지 못했어요. 아래에서 골라 주세요._';

export const NOT_CONFIGURED =
  '아직 `/otp`가 설정되지 않았어요 (맥 미니 .env의 OTP_ACCOUNTS). 봇 관리자에게 문의해 주세요.';
export const DENIED = '`/otp`를 쓸 권한이 없어요. 필요하면 봇 관리자에게 요청해 주세요.';
export const GONE = '그 계정은 더 이상 없어요. `/otp`를 다시 입력해 주세요.';

// ------------------------------------------------------------------ 등록

export interface OtpDeps {
  now?: () => Date;
  lookup?: (name: string) => Promise<string | undefined>;
  /** 웹훅 호출에 쓰는 fetch (테스트용) */
  fetch?: typeof fetch;
  /** response_url로 보내기 (테스트용). 기본은 fetch POST */
  postResponse?: (url: string, body: Record<string, unknown>) => Promise<void>;
  /** verification 답을 기다리는 시간 (기본 5분) */
  resolveTtlMs?: number;
}

/** POST /api/v1/otp/resolve 가 부르는 처리기 */
export interface OtpService {
  resolve(input: ResolveInput): Promise<ResolveResult>;
}

export function registerOtp(app: App, config: Config, deps: OtpDeps = {}): OtpService {
  const otp = config.otp;
  const now = deps.now ?? (() => new Date());
  const lookup = deps.lookup ?? slackChannelLookup(app.client);
  const fetchFn = deps.fetch ?? fetch;
  const postResponse =
    deps.postResponse ??
    (async (url: string, body: Record<string, unknown>) => {
      const r = await fetchFn(url, {
        method: 'POST',
        headers: { 'content-type': 'application/json' },
        body: JSON.stringify(body),
        signal: AbortSignal.timeout(10_000),
      });
      if (!r.ok) throw new Error(`response_url 응답 ${r.status}`);
    });
  /** 이미 보낸 "알아보는 중" 메시지를 바꿔 쓴다 (본인에게만) */
  const replaceWith = (url: string, r: string | Reply) =>
    postResponse(url, { response_type: 'ephemeral', replace_original: true, ...(typeof r === 'string' ? { text: r } : r) });

  let teamId: string | undefined;
  const workspaceTeam = async () => {
    if (!teamId) teamId = (await app.client.auth.test()).team_id;
    return teamId;
  };

  const allowed = async (userId: string, commandTeamId: string | undefined): Promise<boolean> => {
    const allowedUsers = otp?.allowedUsers ?? [];
    if (allowedUsers.length > 0) return canUseOtp({ userId, allowedUsers });
    const [workspaceTeamId, user] = await Promise.all([
      workspaceTeam(),
      app.client.users
        .info({ user: userId })
        .then((r) => r.user as SlackUser | undefined)
        .catch(() => undefined),
    ]);
    return canUseOtp({ userId, allowedUsers, commandTeamId, workspaceTeamId, user });
  };

  /** 기록을 남기고(정했다면) 코드 메시지를 만든다. 기록을 못 남기면 코드 대신 안내를 돌려준다. */
  const issue = async (userId: string, account: OtpAccount, via: Via = 'none'): Promise<string> => {
    if (otp?.logChannel) {
      const channel = await resolveChannel(otp.logChannel, config.channels, lookup).catch(() => undefined);
      const posted = channel
        ? await app.client.chat
            .postMessage({ channel, text: auditMessage(userId, account, now(), via), unfurl_links: false, ...PERSONA })
            .then((r) => !!r.ts)
            .catch(() => false)
        : false;
      if (!posted) {
        app.logger.error(`otp: 사용 기록 채널(${otp.logChannel})에 기록을 남기지 못해 코드를 주지 않았습니다`);
        return `사용 기록 채널(${esc(otp.logChannel)})에 기록을 남길 수 없어서 코드를 보여 주지 않았어요. 봇 관리자에게 알려 주세요.`;
      }
    }
    // 코드는 응답 직전에 계산해야 남은 시간이 정확하다.
    const text = codeMessage(account, totpNow(account.key, now().getTime()), interpretedLine(account, via));
    app.logger.info(`otp: ${userId} → ${account.name} 코드 발급${via === 'verification' ? ' (verification 해석)' : ''}`);
    return text;
  };

  // verification에게 넘긴 요청. 5분 안에 답이 없으면 규칙 결과(후보·전체 목록 버튼)로 대신 답한다.
  const pending = new PendingRequests((id, req) => {
    app.logger.warn(`otp: verification 답 없음 (${id.slice(0, 6)}…), 후보 목록으로 대신`);
    void replaceWith(req.responseUrl, fallbackReply(req.fallback, otp?.accounts ?? [], RESOLVE_TIMEOUT_NOTE)).catch(
      (err) => app.logger.error(`otp: 대체 응답 실패 ${(err as Error).message}`),
    );
  }, deps.resolveTtlMs ?? RESOLVE_TTL_MS);

  /** 정하지 못한 입력을 verification에게 넘긴다. 넘기지 못하면 false (호출한 쪽이 후보 목록으로 답한다). */
  const handOff = async (req: PendingRequest): Promise<boolean> => {
    const resolver = otp?.resolver;
    if (!otp || !resolver || !req.responseUrl) return false;
    const id = pending.add(req);
    try {
      await callWebhook(resolver.webhookUrl, webhookBody(id, req, otp.accounts, resolver.callbackUrl), fetchFn);
      app.logger.info(`otp: ${req.userId} 입력을 verification에게 넘김 (${id.slice(0, 6)}…)`);
      return true;
    } catch (err) {
      pending.take(id);
      app.logger.warn(`otp: verification 웹훅 실패, 후보 목록으로 대신 ${(err as Error).message}`);
      return false;
    }
  };

  app.command('/otp', async ({ command, ack, respond }) => {
    await ack();
    const reply = (r: string | Reply) =>
      respond({ response_type: 'ephemeral', ...(typeof r === 'string' ? { text: r } : r) });
    if (!otp) {
      await reply(NOT_CONFIGURED);
      return;
    }
    const userId = command.user_id;
    try {
      if (!(await allowed(userId, command.team_id))) {
        app.logger.info(`otp: ${userId} 거절 (권한 없음)`);
        await reply(DENIED);
        return;
      }
      const sel = selectAccount(otp.accounts, command.text);
      if (sel.kind === 'list') {
        await reply(listReply(otp.accounts));
        return;
      }
      if (sel.kind === 'code') {
        await reply(await issue(userId, sel.account, sel.via));
        return;
      }
      if (otp.resolver) {
        await reply(RESOLVING);
        const ok = await handOff({
          userId,
          userName: command.user_name,
          responseUrl: command.response_url,
          text: command.text ?? '',
          fallback: sel,
        });
        if (!ok) await replaceWith(command.response_url, fallbackReply(sel, otp.accounts));
        return;
      }
      await reply(fallbackReply(sel, otp.accounts));
    } catch (err) {
      app.logger.error(`otp: 처리 실패 ${(err as Error).message}`);
      await reply('코드를 만드는 중 오류가 났어요. 잠시 뒤 다시 시도해 주세요.').catch(() => undefined);
    }
  });

  // 목록의 서비스 버튼. 누르면 목록은 그대로 두고 그 아래에 본인에게만 코드를 보여 준다.
  app.action<BlockAction<ButtonAction>>(
    { type: 'block_actions', action_id: new RegExp(`^${BUTTON_ACTION}:`) },
    async ({ ack, body, action, respond }) => {
      await ack();
      const reply = (text: string) => respond({ response_type: 'ephemeral', replace_original: false, text });
      const userId = body.user.id;
      try {
        if (!otp) {
          await reply(NOT_CONFIGURED);
          return;
        }
        if (!(await allowed(userId, body.user.team_id ?? body.team?.id))) {
          app.logger.info(`otp: ${userId} 거절 (권한 없음)`);
          await reply(DENIED);
          return;
        }
        const account = accountById(otp.accounts, action.value);
        await reply(account ? await issue(userId, account) : GONE);
      } catch (err) {
        app.logger.error(`otp: 처리 실패 ${(err as Error).message}`);
        await reply('코드를 만드는 중 오류가 났어요. 잠시 뒤 다시 시도해 주세요.').catch(() => undefined);
      }
    },
  );

  if (otp) {
    const who = otp.allowedUsers.length > 0 ? `지정 사용자 ${otp.allowedUsers.length}명` : '워크스페이스 멤버(봇·게스트 제외)';
    app.logger.info(
      `otp: 계정 ${otp.accounts.map((a) => a.name).join(', ')} · 사용 가능: ${who} · 기록 채널: ${otp.logChannel ?? '없음'} · verification 해석: ${otp.resolver ? '켜짐' : '꺼짐'}`,
    );
  }

  return {
    async resolve(input) {
      if (!otp) return { status: 404, body: { ok: false, error: 'otp_disabled' } };
      // 잘못된 account_id는 요청을 쓰지 않고 돌려보낸다 (고쳐서 다시 보낼 수 있게).
      const account = input.account_id === null ? undefined : accountById(otp.accounts, input.account_id);
      if (!pending.has(input.request_id)) return { status: 404, body: { ok: false, error: 'unknown_request' } };
      if (input.account_id !== null && !account) return { status: 400, body: { ok: false, error: 'unknown_account' } };
      const req = pending.take(input.request_id)!;
      const note = input.message?.trim() ? `_verification: ${esc(input.message.trim())}_` : undefined;
      try {
        if (account) await replaceWith(req.responseUrl, await issue(req.userId, account, 'verification'));
        else await replaceWith(req.responseUrl, fallbackReply(req.fallback, otp.accounts, note));
      } catch (err) {
        app.logger.error(`otp: verification 답 전달 실패 ${(err as Error).message}`);
        return { status: 502, body: { ok: false, error: 'respond_failed' } };
      }
      // 응답에는 코드를 넣지 않는다.
      return { status: 200, body: { ok: true } };
    },
  };
}
