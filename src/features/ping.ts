import type { App } from '@slack/bolt';

/** ping 기능이 답하는 멘션인지. 멘션 전달(mention.ts)은 이 경우를 넘기지 않는다. */
export function isPing(text: string): boolean {
  return /\bping\b|핑/i.test(text);
}

/**
 * 예시 기능: 봇을 멘션하면 살아 있다고 답한다.
 * manifest.json의 app_mention 이벤트와 Event Subscriptions Request URL을 켜야 동작한다.
 */
export function registerPing(app: App): void {
  app.event('app_mention', async ({ event, say }) => {
    if (isPing(event.text)) {
      await say({ text: 'pong 🏓 먼잘단 봇이 잘 돌아가고 있어요.', thread_ts: event.ts });
    }
  });
}
