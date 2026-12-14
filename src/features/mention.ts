import type { App } from '@slack/bolt';
import type { Config } from '../config';
import { isPing } from './ping';

/**
 * 봇을 멘션하면 slack-parser(맥 미니의 AI 봇)를 깨운다.
 *
 * MENTION_WEBHOOK_URL이 있으면 멘션 내용을 그 주소로 POST(JSON)한다. 답은 slack-parser가
 * 중계 API(POST /api/v1/messages, thread_ts)로 그 스레드에 올린다. 이 봇은 AI를 부르지 않는다.
 * - `ping` 멘션은 ping 기능이 답하므로 넘기지 않는다.
 * - 받았다는 표시로 원 메시지에 MENTION_ACK_REACTION(기본 :eyes:) 리액션을 단다. 비우면 달지 않는다.
 * - 주소는 비밀값이라 로그에 남기지 않는다. 5초 안에 응답이 없거나 실패하면 로그만 남긴다.
 * - MENTION_WEBHOOK_URL이 없으면 아무것도 하지 않는다.
 */

export const WEBHOOK_TIMEOUT_MS = 5_000;

export interface MentionPayload {
  /** 채널 ID */
  channel: string;
  channel_name?: string;
  /** 멘션한 메시지 ts */
  ts: string;
  /** 답을 달 스레드. 스레드 안 멘션이면 그 부모 ts, 아니면 메시지 ts 자체 */
  thread_ts: string;
  user?: string;
  user_name?: string;
  /** 봇 멘션(<@봇>)을 뺀 본문 */
  text: string;
  /** Slack이 보낸 원문 */
  raw_text: string;
  permalink?: string;
  team?: string;
  /** Slack 이벤트 ID (같은 이벤트 재전송 구분용) */
  event_id?: string;
}

/** 본문에서 이 봇 멘션을 지우고 공백을 정리한다. 다른 사람 멘션은 그대로 둔다. */
export function stripMention(text: string, botUserId?: string): string {
  const re = botUserId ? new RegExp(`<@${botUserId}(?:\\|[^>]*)?>`, 'g') : /^\s*<@[UW][A-Z0-9]+(?:\|[^>]*)?>/;
  return text.replace(re, ' ').replace(/[ \t]+/g, ' ').replace(/ *\n */g, '\n').trim();
}

export interface MentionEventLike {
  channel: string;
  ts: string;
  thread_ts?: string;
  user?: string;
  text?: string;
  team?: string;
  bot_id?: string;
}

export function buildPayload(
  ev: MentionEventLike,
  extra: { botUserId?: string; channelName?: string; userName?: string; permalink?: string; team?: string; eventId?: string },
): MentionPayload {
  const raw = ev.text ?? '';
  const payload: MentionPayload = {
    channel: ev.channel,
    channel_name: extra.channelName,
    ts: ev.ts,
    thread_ts: ev.thread_ts ?? ev.ts,
    user: ev.user,
    user_name: extra.userName,
    text: stripMention(raw, extra.botUserId),
    raw_text: raw,
    permalink: extra.permalink,
    team: ev.team ?? extra.team,
    event_id: extra.eventId,
  };
  // 값이 없는 필드는 JSON에서 빠지게 한다.
  for (const k of Object.keys(payload) as (keyof MentionPayload)[]) if (payload[k] === undefined) delete payload[k];
  return payload;
}

export type WebhookResult = { ok: true; status: number } | { ok: false; status?: number; error: string };

/** 웹훅으로 보낸다. 실패 이유에 주소를 담지 않는다. */
export async function postWebhook(
  url: string,
  payload: MentionPayload,
  fetchFn: typeof fetch = fetch,
  timeoutMs = WEBHOOK_TIMEOUT_MS,
): Promise<WebhookResult> {
  try {
    const res = await fetchFn(url, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json; charset=utf-8', 'User-Agent': 'meonjaldan-bot' },
      body: JSON.stringify(payload),
      signal: AbortSignal.timeout(timeoutMs),
    });
    // 응답 본문은 쓰지 않지만 연결을 정리하려고 버린다.
    await res.body?.cancel().catch(() => undefined);
    return res.ok ? { ok: true, status: res.status } : { ok: false, status: res.status, error: `HTTP ${res.status}` };
  } catch (err) {
    const e = err as Error & { cause?: { code?: string } };
    if (e.name === 'TimeoutError' || e.name === 'AbortError') return { ok: false, error: `${timeoutMs / 1000}초 안에 응답 없음` };
    return { ok: false, error: e.cause?.code ?? e.name ?? 'request_failed' };
  }
}

/** 이름 조회 결과를 잠깐 기억한다 (멘션마다 같은 API를 부르지 않게) */
function cached<T>(ttlMs: number, load: (key: string) => Promise<T | undefined>) {
  const map = new Map<string, { at: number; v: T | undefined }>();
  return async (key: string): Promise<T | undefined> => {
    const hit = map.get(key);
    if (hit && Date.now() - hit.at < ttlMs) return hit.v;
    const v = await load(key).catch(() => undefined);
    if (map.size > 500) map.clear();
    map.set(key, { at: Date.now(), v });
    return v;
  };
}

export interface MentionDeps {
  fetch?: typeof fetch;
}

export function registerMention(app: App, config: Config, deps: MentionDeps = {}): void {
  const url = config.mention.webhookUrl;
  if (!url) return;
  const reaction = config.mention.ackReaction;
  const fetchFn = deps.fetch ?? fetch;

  const channelName = cached(60 * 60_000, async (id) => (await app.client.conversations.info({ channel: id })).channel?.name);
  const userName = cached(60 * 60_000, async (id) => {
    const u = (await app.client.users.info({ user: id })).user;
    return u?.profile?.display_name || u?.profile?.real_name || u?.real_name || u?.name;
  });

  // Slack이 같은 이벤트를 다시 보내도(3초 안에 응답 못 받은 경우 등) 한 번만 넘긴다.
  const seen = new Set<string>();

  app.event('app_mention', async ({ event, context, body }) => {
    const ev = event as unknown as MentionEventLike;
    if (isPing(ev.text ?? '')) return;
    // 봇 자신이 쓴 글은 넘기지 않는다 (slack-parser 답글이 다시 멘션을 부르는 고리 방지).
    if ((context.botUserId && ev.user === context.botUserId) || (context.botId && ev.bot_id === context.botId)) return;
    const key = `${ev.channel}:${ev.ts}`;
    if (seen.has(key)) return;
    if (seen.size > 1000) seen.clear();
    seen.add(key);

    const [chName, uName, permalink] = await Promise.all([
      channelName(ev.channel),
      ev.user ? userName(ev.user) : Promise.resolve(undefined),
      app.client.chat
        .getPermalink({ channel: ev.channel, message_ts: ev.ts })
        .then((r) => r.permalink)
        .catch(() => undefined),
      reaction
        ? app.client.reactions.add({ channel: ev.channel, timestamp: ev.ts, name: reaction }).catch(() => undefined)
        : undefined,
    ]);
    const b = body as { team_id?: string; event_id?: string };
    const payload = buildPayload(ev, {
      botUserId: context.botUserId,
      channelName: chName,
      userName: uName,
      permalink,
      team: b.team_id,
      eventId: b.event_id,
    });
    const r = await postWebhook(url, payload, fetchFn);
    if (r.ok) app.logger.info(`mention: ${ev.channel} ${ev.ts} 넘김 (HTTP ${r.status})`);
    else app.logger.warn(`mention: ${ev.channel} ${ev.ts} 넘기기 실패 (${r.error})`);
  });

  app.logger.info(`mention: 멘션을 slack-parser 웹훅으로 넘김 (리액션: ${reaction ? `:${reaction}:` : '없음'})`);
}
