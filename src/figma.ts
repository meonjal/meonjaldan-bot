import { createHash, timingSafeEqual } from 'node:crypto';
import express, { type ErrorRequestHandler } from 'express';
import { z } from 'zod';
import type { Config } from './config';

const PublishSchema = z.object({
  file_key: z.string().regex(/^[a-zA-Z0-9]+$/),
  file_name: z.string().trim().min(1),
  timestamp: z.iso.datetime({ offset: true }),
  description: z.string().optional(),
  triggered_by: z.object({ id: z.string(), handle: z.string() }),
});

const hash = (value: string) => createHash('sha256').update(value, 'utf8').digest();
const escapeSlack = (value: string) => value.replaceAll('&', '&amp;').replaceAll('<', '&lt;').replaceAll('>', '&gt;');
const DEDUP_MS = 60 * 60_000;

function publishMessage(event: z.infer<typeof PublishSchema>): string {
  // Slack 링크 표기에서 |와 줄바꿈은 파일 이름의 일부로 쓸 수 없다.
  const fileName = escapeSlack(event.file_name.slice(0, 250).replace(/[|\r\n]/g, ' '));
  const author = escapeSlack(event.triggered_by.handle.trim().slice(0, 200));
  const description = escapeSlack(event.description?.trim().slice(0, 2_000) ?? '');
  return [
    '*Figma 라이브러리가 게시됐어요*',
    `<https://www.figma.com/design/${event.file_key}|${fileName}>`,
    author && `게시자: ${author}`,
    description,
  ].filter(Boolean).join('\n');
}

export function figmaRouter(config: NonNullable<Config['figma']>, log: (message: string) => void) {
  const router = express.Router();
  const expected = hash(config.passcode);
  const deliveries = new Map<string, Promise<void>>();

  async function sendToSlack(text: string): Promise<void> {
    const response = await fetch(config.slackWebhookUrl, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ text, unfurl_links: false, unfurl_media: false }),
      redirect: 'error',
      signal: AbortSignal.timeout(5_000),
    });
    await response.body?.cancel();
    if (!response.ok) throw new Error(`HTTP ${response.status}`);
  }

  router.post('/', express.json({ limit: '1mb' }), async (req, res) => {
    const { passcode, event_type: eventType } = req.body ?? {};
    if (typeof passcode !== 'string' || !timingSafeEqual(expected, hash(passcode))) {
      res.sendStatus(401);
      return;
    }
    if (eventType !== 'LIBRARY_PUBLISH') {
      // Figma가 웹훅을 등록할 때 보내는 PING에도 200으로 응답한다.
      res.sendStatus(200);
      return;
    }

    const parsed = PublishSchema.safeParse(req.body);
    if (!parsed.success) {
      res.sendStatus(400);
      return;
    }
    const event = parsed.data;
    // 같은 게시 시각의 에셋별 이벤트와 Figma의 재전송은 같은 메시지로 처리한다.
    const key = JSON.stringify([event.file_key, new Date(event.timestamp).toISOString(), event.triggered_by.id]);
    let delivery = deliveries.get(key);
    if (!delivery) {
      delivery = sendToSlack(publishMessage(event)).then(
        () => {
          setTimeout(() => deliveries.delete(key), DEDUP_MS).unref();
        },
        (error: unknown) => {
          deliveries.delete(key);
          throw error;
        },
      );
      deliveries.set(key, delivery);
    }

    try {
      await delivery;
      res.sendStatus(200);
    } catch {
      // fetch 오류나 Slack 응답에는 웹훅 URL이 들어 있을 수 있다.
      log('Figma 라이브러리 게시 알림을 Slack에 보내지 못했습니다');
      res.sendStatus(502);
    }
  });

  const handleParseError: ErrorRequestHandler = (error, _req, res, _next) => {
    // JSON 파싱 오류에 요청 본문 일부가 들어 있을 수 있다.
    const status = error.status;
    res.sendStatus(status === 400 || status === 413 || status === 415 ? status : 500);
  };
  router.use(handleParseError);

  return router;
}
