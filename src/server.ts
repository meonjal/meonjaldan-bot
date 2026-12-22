import express from 'express';
import { App, ExpressReceiver, LogLevel } from '@slack/bolt';
import type { Config } from './config';
import { registerFeatures } from './features';
import { figmaRouter } from './figma';
import { readRevision } from './version';
import { type Poster, slackChannelLookup, slackPoster } from './relay/poster';
import { relayRouter } from './relay/router';
import { otpResolveRouter } from './otp/resolver';

const LOG_LEVELS: Record<Config['logLevel'], LogLevel> = {
  debug: LogLevel.DEBUG,
  info: LogLevel.INFO,
  warn: LogLevel.WARN,
  error: LogLevel.ERROR,
};

export interface BuiltServer {
  app: App;
  receiver: ExpressReceiver;
  http: express.Express;
}

/**
 * Express 앱 하나에 Slack, 외부 중계 API, Figma 웹훅을 붙인다.
 *  - /slack/events : Slack이 보내는 이벤트·명령 (Bolt가 서명을 검증)
 *  - /api/v1/*     : 예약 작업 등 외부에서 내용을 보내면 Slack에 올려 주는 중계 API (API 키 검증)
 *  - /webhooks/figma : Figma 라이브러리 게시 알림 (Figma passcode 검증)
 *  - /api/v1/otp/resolve : verification 봇이 /otp 해석 결과를 돌려주는 곳 (OTP_RESOLVER_API_KEY, 켰을 때만)
 */
export function buildServer(
  config: Config,
  opts: { poster?: Poster; lookup?: (name: string) => Promise<string | undefined> } = {},
): BuiltServer {
  const http = express();
  http.disable('x-powered-by');
  // Cloudflare Tunnel 뒤에서 실제 접속 IP를 읽기 위해 프록시 1단계를 신뢰한다.
  http.set('trust proxy', 1);

  const receiver = new ExpressReceiver({
    signingSecret: config.slackSigningSecret,
    app: http,
    logLevel: LOG_LEVELS[config.logLevel],
  });

  const app = new App({
    token: config.slackBotToken,
    receiver,
    logLevel: LOG_LEVELS[config.logLevel],
  });

  const version = readRevision();
  const features = registerFeatures(app, config, version);

  // version: 지금 돌고 있는 커밋. 배포 스크립트가 새 버전이 떴는지 이 값으로 확인한다.
  http.get('/healthz', (_req, res) => {
    res.json(version ? { ok: true, version } : { ok: true });
  });

  if (config.figma) {
    http.use('/webhooks/figma', figmaRouter(config.figma, (message) => app.logger.error(message)));
  }

  // 중계 API 라우터는 /api/v1 아래 모든 요청에 중계 키를 요구하므로, 다른 키를 쓰는 OTP 라우터를 먼저 붙인다.
  if (config.otp?.resolver) {
    http.use(
      '/api/v1/otp',
      otpResolveRouter({
        apiKeys: config.otp.resolver.apiKeys,
        rateLimitPerMin: config.rateLimitPerMin,
        resolve: (input) => features.otp.resolve(input),
        log: (m) => app.logger.error(m),
      }),
    );
  }

  http.use(
    '/api/v1',
    relayRouter({
      apiKeys: config.apiKeys,
      channels: config.channels,
      lookup: opts.lookup ?? slackChannelLookup(app.client),
      rateLimitPerMin: config.rateLimitPerMin,
      poster: opts.poster ?? slackPoster(app.client),
      log: (m) => app.logger.info(m),
    }),
  );

  return { app, receiver, http };
}
