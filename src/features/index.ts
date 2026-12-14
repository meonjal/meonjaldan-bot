import type { App } from '@slack/bolt';
import type { Config } from '../config';
import { registerArchive } from './archive';
import { registerCalendar } from './calendar';
import { registerDeploy } from './deploy';
import { registerMention } from './mention';
import { type OtpService, registerOtp } from './otp';
import { registerPing } from './ping';

/**
 * Slack 안에서 동작하는 기능(슬래시 명령, 멘션, 버튼 등)을 여기에 모은다.
 * 새 기능은 features/ 아래 파일 하나로 만들고 이 목록에 한 줄 추가한다.
 * Slack 앱 설정(manifest.json)에도 해당 명령·이벤트를 추가해야 실제로 들어온다.
 */
export interface Features {
  /** POST /api/v1/otp/resolve 처리기 (server.ts가 HTTP에 붙인다) */
  otp: OtpService;
}

export function registerFeatures(app: App, config: Config, version?: string): Features {
  registerPing(app);
  registerDeploy(app, config, version);
  registerCalendar(app, config);
  const otp = registerOtp(app, config);
  registerArchive(app, config);
  registerMention(app, config);
  return { otp };
}
