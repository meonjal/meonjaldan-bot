import express from 'express';
import request from 'supertest';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { figmaRouter } from '../src/figma';

const passcode = 'a'.repeat(64);
const slackWebhookUrl = 'https://hooks.slack.com/services/T00000000/B00000000/example';
const publish = {
  passcode,
  event_type: 'LIBRARY_PUBLISH',
  file_key: 'DesignLibrary123',
  file_name: '먼잘단 디자인 시스템',
  timestamp: '2026-06-15T12:00:00Z',
  triggered_by: { handle: '디자이너', id: '1' },
  description: '변수 업데이트 <!channel>',
};

function setup() {
  const slack = vi.fn<typeof fetch>().mockImplementation(async () => new Response('ok'));
  vi.stubGlobal('fetch', slack);
  const log = vi.fn();
  const app = express();
  app.use('/webhooks/figma', figmaRouter({ passcode, slackWebhookUrl }, log));
  const post = () => request(app).post('/webhooks/figma');
  return { post, send: (body: object) => post().send(body), slack, log };
}

afterEach(() => vi.unstubAllGlobals());

describe('POST /webhooks/figma', () => {
  it('passcode를 검증하고 PING과 다른 이벤트는 Slack에 올리지 않는다', async () => {
    const { send, slack } = setup();
    expect((await send({ ...publish, passcode: 'wrong' })).status).toBe(401);
    expect((await send({ event_type: 'PING', passcode })).status).toBe(200);
    expect((await send({ ...publish, event_type: 'FILE_UPDATE' })).status).toBe(200);
    expect((await send({ ...publish, file_key: '/' })).status).toBe(400);
    expect(slack).not.toHaveBeenCalled();
  });

  it('동시에 도착한 한 게시의 이벤트는 한 번만 보내고 다음 게시를 보낸다', async () => {
    const { send, slack } = setup();
    const [first, second] = await Promise.all([
      send({ ...publish, created_components: [{ key: 'component', name: '버튼' }] }),
      send({ ...publish, created_styles: [{ key: 'style', name: '제목' }] }),
    ]);
    expect(first.status).toBe(200);
    expect(second.status).toBe(200);
    expect(slack).toHaveBeenCalledTimes(1);
    const [url, options] = slack.mock.calls[0];
    expect(url).toBe(slackWebhookUrl);
    const message = JSON.parse(String(options?.body));
    expect(message.text).toContain('<https://www.figma.com/design/DesignLibrary123|먼잘단 디자인 시스템>');
    expect(message.text).toContain('게시자: 디자이너');
    expect(message.text).toContain('변수 업데이트 &lt;!channel&gt;');
    expect((await send({ ...publish, timestamp: '2026-06-15T12:01:00Z' })).status).toBe(200);
    expect(slack).toHaveBeenCalledTimes(2);
  });

  it('깨진 JSON을 거절할 때 응답에 passcode를 넣지 않는다', async () => {
    const { post, slack, log } = setup();
    const result = await post().type('json').send(`{"passcode":"${passcode}"`);
    expect(result.status).toBe(400);
    expect(result.text).toBe('Bad Request');
    expect(slack).not.toHaveBeenCalled();
    expect(log).not.toHaveBeenCalled();
  });

  it('Slack 전송 실패 후 Figma에서 다시 보내면 재시도한다', async () => {
    const { send, slack, log } = setup();
    slack.mockResolvedValueOnce(new Response(null, { status: 503 }));
    expect((await send(publish)).status).toBe(502);
    expect(log).toHaveBeenCalledTimes(1);
    expect((await send(publish)).status).toBe(200);
    expect(slack).toHaveBeenCalledTimes(2);
  });
});
