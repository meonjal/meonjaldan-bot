import { randomBytes } from 'node:crypto';
import express, { type Router } from 'express';
import { z } from 'zod';
import type { OtpAccount } from '../config';
import { bearerAuth } from '../relay/auth';
import { rateLimit } from '../relay/rateLimit';
import type { Selection } from './match';

/**
 * 규칙으로 계정을 정하지 못한 /otp 입력을 Orca verification 봇에게 넘기고, 답을 받는다.
 *
 *   /otp 애매한 말 ─▶ 본인에게 "알아보는 중" ─▶ 웹훅 POST (request_id, 입력, 계정 목록)
 *   verification ─▶ POST /api/v1/otp/resolve {request_id, account_id | null, message?}
 *                ─▶ 봇이 코드를 계산해 그 사람의 response_url로 본인에게만 보냄
 *
 * - 웹훅에는 비밀키·코드를 절대 넣지 않는다. resolve 응답에도 코드를 넣지 않는다({ok: true}만).
 * - request_id는 난수, 한 번만 쓸 수 있고 5분 뒤 사라진다. 5분 안에 답이 없으면 후보 버튼으로 대신 답한다.
 * - 대기 목록은 메모리에만 둔다. 봇이 재시작되면 진행 중이던 요청은 사라진다(사용자는 다시 /otp).
 */

export const RESOLVE_TTL_MS = 5 * 60_000;
export const WEBHOOK_TIMEOUT_MS = 5_000;
export const MESSAGE_MAX = 300;

/** 정하지 못한 규칙 결과 */
export type Unresolved = Extract<Selection, { kind: 'candidates' | 'unknown' }>;

export interface PendingRequest {
  userId: string;
  userName?: string;
  responseUrl: string;
  /** 사용자가 쓴 말 (원문) */
  text: string;
  /** verification이 답하지 못하면 보여 줄 규칙 결과 */
  fallback: Unresolved;
}

/** 1회용·만료되는 대기 목록 */
export class PendingRequests {
  private readonly items = new Map<string, { req: PendingRequest; timer: NodeJS.Timeout }>();

  constructor(
    private readonly onExpire: (id: string, req: PendingRequest) => void,
    private readonly ttlMs = RESOLVE_TTL_MS,
  ) {}

  add(req: PendingRequest): string {
    const id = randomBytes(18).toString('base64url');
    const timer = setTimeout(() => {
      if (this.items.delete(id)) this.onExpire(id, req);
    }, this.ttlMs);
    timer.unref?.();
    this.items.set(id, { req, timer });
    return id;
  }

  has(id: string): boolean {
    return this.items.has(id);
  }

  /** 꺼내면서 지운다 (한 번만 쓸 수 있다) */
  take(id: string): PendingRequest | undefined {
    const item = this.items.get(id);
    if (!item) return undefined;
    clearTimeout(item.timer);
    this.items.delete(id);
    return item.req;
  }

  get size(): number {
    return this.items.size;
  }
}

/** 웹훅에 보낼 계정 정보 (비밀키 없음) */
export function accountMetadata(accounts: readonly OtpAccount[]) {
  return accounts.map((a) => ({
    id: a.name,
    account: a.account ?? null,
    service: a.service ?? null,
    aliases: a.aliases ?? [],
  }));
}

export interface WebhookBody {
  request_id: string;
  text: string;
  user_id: string;
  user_name: string | null;
  accounts: ReturnType<typeof accountMetadata>;
  /** 규칙으로 좁힌 후보 식별자 (동점일 때). 아무것도 안 맞았으면 빈 목록 */
  rule_candidates: string[];
  callback_url: string;
}

export function webhookBody(
  requestId: string,
  req: PendingRequest,
  accounts: readonly OtpAccount[],
  callbackUrl: string,
): WebhookBody {
  return {
    request_id: requestId,
    text: req.text,
    user_id: req.userId,
    user_name: req.userName ?? null,
    accounts: accountMetadata(accounts),
    rule_candidates: req.fallback.kind === 'candidates' ? req.fallback.accounts.map((a) => a.name) : [],
    callback_url: callbackUrl,
  };
}

/** 웹훅을 부른다. 2xx가 아니거나 시간이 넘으면 오류를 던진다 (본문은 남기지 않는다). */
export async function callWebhook(
  url: string,
  body: WebhookBody,
  fetchFn: typeof fetch = fetch,
  timeoutMs = WEBHOOK_TIMEOUT_MS,
): Promise<void> {
  const r = await fetchFn(url, {
    method: 'POST',
    headers: { 'content-type': 'application/json', 'user-agent': 'meonjaldan-bot' },
    body: JSON.stringify(body),
    signal: AbortSignal.timeout(timeoutMs),
  });
  if (!r.ok) throw new Error(`웹훅 응답 ${r.status}`);
}

export const ResolveSchema = z.object({
  request_id: z.string().min(1).max(200),
  account_id: z.string().min(1).max(100).nullable(),
  message: z.string().max(MESSAGE_MAX).optional(),
});

export type ResolveInput = z.infer<typeof ResolveSchema>;

export interface ResolveResult {
  status: number;
  body: { ok: boolean; error?: string };
}

/**
 * POST /resolve (/api/v1/otp 아래에 붙인다). 중계 API와 다른 키(OTP_RESOLVER_API_KEY)로 인증하고 키당 분당 횟수를 제한한다.
 * 응답에는 코드를 넣지 않는다.
 */
export function otpResolveRouter(deps: {
  apiKeys: string[];
  rateLimitPerMin: number;
  resolve: (input: ResolveInput) => Promise<ResolveResult>;
  log?: (msg: string) => void;
}): Router {
  const router = express.Router();
  router.use(express.json({ limit: '16kb' }));
  router.use(bearerAuth(deps.apiKeys));
  router.use(rateLimit(deps.rateLimitPerMin));
  router.post('/resolve', async (req, res) => {
    const parsed = ResolveSchema.safeParse(req.body);
    if (!parsed.success) {
      res.status(400).json({
        ok: false,
        error: 'invalid_payload',
        details: parsed.error.issues.map((i) => ({ path: i.path.join('.'), message: i.message })),
      });
      return;
    }
    try {
      const r = await deps.resolve(parsed.data);
      res.status(r.status).json(r.body);
    } catch (err) {
      deps.log?.(`otp resolve 실패 ${(err as Error).message}`);
      res.status(500).json({ ok: false, error: 'internal_error' });
    }
  });
  return router;
}
