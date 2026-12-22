# meonjaldan-bot

먼잘단 팀 Slack 워크스페이스에 설치하는 **하나의 Slack 앱**과 그 서버입니다.
Slack 무료 플랜의 앱 개수 제한 때문에, 기능마다 앱을 따로 만들지 않고 이 앱 하나에 모읍니다.

지금 들어 있는 기능:

| 기능 | 설명 |
| --- | --- |
| 중계 API `POST /api/v1/messages` | 외부(예약 작업 등)에서 내용을 보내면 원하는 공개 채널에 봇으로 올립니다. 아이디어 뱅크 트렌드·다이제스트가 이 방식으로 들어옵니다. |
| 보내는 이름·아이콘 바꾸기 | 요청마다 `persona`로 "아이디어 뱅크 💡"처럼 다른 이름으로 올릴 수 있습니다. |
| 멘션 핑 (예시) | 봇을 멘션하고 `ping`이라고 쓰면 답합니다. Slack 이벤트를 켜야 동작합니다. |
| 노션 일정 `/calendar` | 먼잘단 노션 `일정` DB를 Slack에서 봅니다. `CALENDAR_CHANNEL`을 정하면 월요일엔 이번 주 일정, 다른 날엔 내일 일정(D-1)을 자동으로 올립니다. |
| Figma 라이브러리 게시 | Figma에서 라이브러리를 게시하면 지정한 Slack 채널에 파일 링크, 게시자, 게시 설명을 보냅니다. |
| 공용 계정 인증 코드 `/otp` | 공용 이메일로 가입한 서비스(Google·GitHub·Notion 등)의 2단계 인증 코드를 본인에게만 보여 줍니다. `/otp 구글`, `/otp 깃허브 2fa`처럼 자유롭게 써도 되고, 애매하면 Orca verification 봇이 해석합니다. |
| Slack에서 배포 `/deploy` | 먼잘단 봇의 main 최신 커밋을 맥 미니에 배포합니다. 워크스페이스 멤버 누구나, 어느 채널에서든 쓸 수 있고 기록은 항상 #deploy에 남습니다. |
| Slack 대화 보관 | 공개 채널 대화를 맥 미니의 SQLite 파일(`.archive/slack.db`)에 모읍니다. 매일 새벽 동기화 + 실시간 보강. AI 봇(slack-parser)이 Slack 내용을 근거로 답할 때 읽습니다. |
| 멘션 → slack-parser | 봇을 멘션하면 `MENTION_WEBHOOK_URL`로 멘션 내용을 넘겨 slack-parser를 깨웁니다. 답은 slack-parser가 중계 API로 그 스레드에 답니다. |

```
예약 작업(Claude 등) ──HTTPS + API 키──▶ Cloudflare Tunnel ──▶ 맥 미니 localhost:4736 ──▶ Slack
Slack 이벤트·명령   ──HTTPS + Slack 서명──▶      〃          ──▶      /slack/events
Slack /deploy        ──▶ 맥 미니 배포 작업 ──▶ GitHub main 빌드·전환 (+ manifest.json을 Slack 앱 설정에 반영)
```

- 언어: TypeScript (Node.js 22.13+, 대화 보관에 내장 `node:sqlite` 사용)
- Slack 프레임워크: [Bolt for JavaScript](https://docs.slack.dev/tools/bolt-js/) (Slack 공식)

## 중계 API

### `POST /api/v1/messages`

헤더: `Authorization: Bearer <RELAY_API_KEYS 중 하나>`, `Content-Type: application/json`

| 필드 | 필수 | 설명 |
| --- | --- | --- |
| `channel` | O | 채널 이름(`reference`, `#reference`)이나 채널 ID. 공개 채널이면 어디든 됩니다 (비공개 채널은 봇을 초대해야 함) |
| `text` | O | 본문. Slack mrkdwn 형식(굵게 `*글자*`, 링크 `<URL\|글자>`). 39,000자까지 |
| `replies` |  | 본 메시지 스레드에 차례로 달 답글 목록 (30개까지) |
| `thread_ts` |  | 이미 있는 메시지의 스레드에 달 때 그 메시지 `ts` |
| `persona` |  | `{ "username": "아이디어 뱅크", "icon_emoji": ":bulb:" }` 또는 `icon_url`(https) |
| `unfurl` |  | 링크 미리보기 펼치기. 기본 `false` |

```bash
curl -s https://meonjaldan-bot.kkardy.dev/api/v1/messages \
  -H "Authorization: Bearer $MEONJALDAN_API_KEY" \
  -H "Content-Type: application/json" \
  -d '{
    "channel": "reference",
    "persona": { "username": "아이디어 뱅크", "icon_emoji": ":bulb:" },
    "text": "*트렌드 · 12월 5일 (토)*\n오늘의 결론...",
    "replies": ["*플랫폼별 상위*\n구글 한국: ..."]
  }'
```

응답

```json
{ "ok": true, "channel": "C0123456789", "ts": "1765000000.000100",
  "permalink": "https://meonjaldan.slack.com/archives/...", "replies": [{ "ts": "..." }] }
```

| 상태 | `error` | 뜻 |
| --- | --- | --- |
| 400 | `invalid_payload` | 필드 형식 오류 (`details`에 이유) |
| 401 | `unauthorized` | API 키가 없거나 틀림 |
| 404 | `channel_not_found` | 그런 이름의 공개 채널이 없음 |
| 429 | `rate_limited` | 키당 1분 요청 수 초과 (`Retry-After` 초 뒤 재시도) |
| 502 | `slack_error` | Slack이 거절함. `slack_error`에 이유(예: `not_in_channel`). 본 메시지가 이미 올라갔다면 `ts`, `replies_posted` 포함 |

### `GET /api/v1/channels`

`CHANNELS`에 적은 별칭 목록을 돌려줍니다 (API 키 필요). 별칭은 선택 사항이라 비어 있을 수 있습니다.

### `GET /healthz`

서버가 살아 있는지 확인합니다 (인증 없음). 맥 미니 릴리스로 돌 때는 `version`(커밋 SHA)도 함께 줍니다.

## Slack에서 배포하기 (`/deploy`)

| 명령 | 하는 일 |
| --- | --- |
| `/deploy` | 지금 버전과 main 최신 커밋, 새로 들어갈 커밋 목록, CI 결과를 본인에게만 보여 줍니다. CI가 통과했으면 **[배포하기]** 버튼이 나옵니다. |
| `/deploy status` | 지금 돌고 있는 버전, 마지막 배포 시각과 배포한 사람 |
| `/deploy rollback` | 직전 버전으로 되돌리는 **[되돌리기]** 버튼 |

버튼을 누르면:

1. #deploy 채널(`DEPLOY_CHANNEL`)에 "누가 먼잘단 봇의 어떤 커밋을 배포하는지" 글이 올라갑니다. 어느 채널에서 입력했든 기록은 여기에 모입니다.
   #deploy는 다른 서비스 배포에도 쓰는 채널이라, 봇이 남기는 글에는 모두 "먼잘단 봇"이 들어갑니다.
2. 맥 미니의 배포 작업(launchd `dev.meonjaldan.deploy` → `deploy/deploy.sh`)이 깨어납니다.
   봇과 다른 작업이라 봇을 재시작해도 배포가 끊기지 않습니다.
3. main에 있는 커밋인지, GitHub Actions CI가 통과했는지 다시 확인합니다.
4. `releases/<커밋>/`에 따로 빌드합니다. 지금 돌고 있는 폴더는 건드리지 않습니다.
5. `current` 링크를 새 폴더로 바꾸고 봇을 재시작한 뒤, `/healthz`가 새 커밋을 돌려주는지 30초 동안 확인합니다.
6. 결과를 스레드에 답니다. 새 버전이 뜨지 않으면 **직전 버전으로 자동으로 되돌립니다.**
7. 그 버전의 `manifest.json`이 바뀌었으면 Slack 앱 설정(슬래시 명령·이벤트·권한)에도 반영합니다. 아래 "기능 추가하기" 참고.

- #deploy 채널이 없거나 보관돼서 글을 쓸 수 없으면 시작하지 않고 안내만 합니다.
- 기록 채널은 맥 미니 `.env`의 `DEPLOY_CHANNEL`(채널 이름이나 ID, 기본값 `deploy`)로 바꿀 수 있습니다.
- 배포되는 코드는 항상 GitHub `main`입니다. 그래서 main 브랜치 보호(PR 리뷰, CI 필수)를 켜 두는 것을 권합니다.
- 한 번에 하나만 진행됩니다. 진행 중에 누르면 "진행 중"이라고 답합니다.
- 로그: `logs/deploy.log`

맥 미니 폴더 구조:

```
~/meonjaldan-bot/
  .env                      비밀값 (릴리스마다 링크로 연결)
  releases/<커밋>/           커밋마다 빌드한 폴더 (최근 5개 보관)
  current  → releases/...   launchd가 실행하는 버전
  previous → releases/...   /deploy rollback 대상
  .deploy/                  요청·잠금·배포 기록(history)
  .calendar/sent.json       일정 자동 공지 보낸 기록
  .archive/slack.db         Slack 대화 보관 DB (권한 600, 릴리스 밖이라 배포·되돌리기와 상관없이 유지)
  .slack-config-token       (선택) manifest 자동 반영용 앱 설정 refresh token
  logs/                     out.log, err.log, deploy.log
```

## 노션 일정 (`/calendar`)

| 명령 | 하는 일 |
| --- | --- |
| `/calendar` | 앞으로 30일 일정 (본인에게만 보임) |
| `/calendar week` | 이번 주(월~일) 일정 |
| `/calendar month` | 이번 달 일정 |

자동 공지 (`CALENDAR_CHANNEL`을 정했을 때, 매일 `CALENDAR_NOTIFY_HOUR`시 KST)

- **월요일**: 이번 주 일정을 모아서 올립니다.
- **화~일**: 내일 일정이 있으면 D-1 알림을 올립니다. 일정이 없는 날은 아무것도 올리지 않습니다.
- 보낸 기록은 `~/meonjaldan-bot/.calendar/sent.json`에 남아서, 재시작하거나 `/deploy`해도 같은 공지를 두 번 올리지 않습니다.
  정한 시각에 봇이 꺼져 있었다면 그날 안에 다시 켜졌을 때 올립니다.

설정 (노션 워크스페이스 **관리자**가 해야 합니다. 게스트는 integration을 연결할 수 없습니다)

1. https://www.notion.so/profile/integrations → **New integration** → 종류 Internal, 권한은 **Read content**만 켭니다.
2. **Internal Integration Secret**을 맥 미니 `.env`의 `NOTION_TOKEN`에 넣습니다.
3. 노션 `일정` DB 페이지 → `···` → **Connections** → 방금 만든 integration을 추가합니다. 이걸 빼먹으면 `/calendar`가 404 안내를 보여 줍니다.
4. `.env`에 `NOTION_CALENDAR_ID`(DB 링크나 ID)와 `CALENDAR_CHANNEL`(선택)을 넣고 재시작하거나 `/deploy` 합니다.

DB 속성은 제목(title)과 날짜(`NOTION_DATE_PROPERTY`, 기본 `Date`)만 쓰고, 다중 선택(`Tags`)이 있으면 태그로 함께 보여 줍니다.

## Figma 라이브러리 게시 알림

1. Slack 앱 설정의 **Incoming Webhooks**에서 알림을 받을 채널을 선택해 웹훅을 만들고, 맥 미니 `~/meonjaldan-bot/.env`의 `FIGMA_SLACK_WEBHOOK_URL`에 URL을 저장합니다. Slack 앱 manifest로 설정을 관리한다면 Incoming Webhooks를 켠 설정도 manifest에 반영합니다.
2. `openssl rand -hex 32`로 만든 값을 같은 파일의 `FIGMA_WEBHOOK_PASSCODE`에 저장합니다. 변경이 포함된 버전으로 봇을 배포합니다.
3. Figma REST API의 `POST https://api.figma.com/v2/webhooks`로 아래 내용을 등록합니다. 대상 파일에 접근할 수 있는 `webhooks:write` 권한의 Figma 토큰을 사용합니다. Personal Access Token은 `X-Figma-Token` 헤더에 넣습니다.

   ```json
   {
     "event_type": "LIBRARY_PUBLISH",
     "context": "file",
     "context_id": "Figma 파일 URL의 /design/ 뒤 파일 키",
     "endpoint": "https://meonjaldan-bot.kkardy.dev/webhooks/figma",
     "passcode": "FIGMA_WEBHOOK_PASSCODE와 같은 값"
   }
   ```

4. 웹훅 생성 시 Figma가 보내는 `PING`의 응답이 200인지 확인한 뒤, 테스트 라이브러리를 게시해 Slack에서 확인합니다.

Figma는 한 게시에서 컴포넌트, 스타일, 변수 변경을 각각 전송할 수 있습니다. 봇은 같은 파일·게시자·시각의 이벤트를 실행 중 한 시간 동안 하나로 처리합니다. Slack 전송에 실패하면 Figma가 다시 시도할 수 있도록 502를 반환합니다. [Figma 웹훅 API](https://developers.figma.com/docs/rest-api/webhooks-endpoints/#post-webhook)

## 공용 계정 인증 코드 (`/otp`)

팀 공용 이메일(예: `meonjaldan@gmail.com`) 하나로 Google·GitHub·Notion 같은 여러 서비스에 가입하면 서비스마다 2단계 인증(TOTP)이 따로 생깁니다.
`/otp`는 그 코드를 Slack에서 바로 보여 줘서, 오너의 휴대폰·메일 인증을 기다리지 않아도 되게 합니다.

| 입력 예 | 하는 일 |
| --- | --- |
| `/otp` | 계정이 하나면 그 코드, 여럿이면 **서비스별 버튼** (누르면 본인에게만 코드) |
| `/otp 구글` · `/otp github` · `/otp 깃허브 2fa` | 서비스 이름(한국어·영어), 식별자로 |
| `/otp 먼잘단 지메일 로그인 코드 줘` | 정해진 형식 없이 문장으로 써도 됩니다 |
| `/otp meonjaldan@gmail.com` | 그 이메일의 서비스가 여럿이면 후보 버튼과 명령 예시 |
| `/otp meonjaldan@gmail.com google` | 이메일 + 서비스 |

- 답은 **본인에게만** 보입니다. "meonjaldan@gmail.com · Google 인증 코드"처럼 이메일과 서비스를 함께 보여 주고, 무엇으로 이해했는지도 한 줄 적습니다.
  남은 유효 시간(초)을 보여 주고, 5초 이하로 남았으면 다음 코드도 함께 보여 줍니다.
- 코드는 Google Authenticator 같은 인증 앱과 같은 방식(RFC 6238 TOTP: SHA1, 30초, 6자리)으로 맥 미니에서 계산합니다.
  비밀키는 맥 미니 `.env`에만 있고, 코드와 비밀키는 어떤 로그에도 남기지 않습니다.
- 쓸 수 있는 사람: `OTP_ALLOWED_USERS`에 적은 사람만. 비워 두면 워크스페이스 멤버 누구나(봇·게스트·다른 조직 제외).
- `OTP_LOG_CHANNEL`을 정하면 누가·언제·어느 계정(식별자·이메일·서비스) 코드를 받았는지 남깁니다. 코드 값은 남기지 않습니다.
  기록을 남길 수 없으면(채널이 없거나 비공개 채널에 봇이 없음) 코드를 주지 않습니다.

### 입력 해석

1. **규칙** (항상, 외부 호출 없음): 입력을 소문자로 바꾸고 Slack이 바꿔 보낸 이메일 링크(`<mailto:…|…>`)와 문장부호를 걷어 냅니다.
   "코드·줘·로그인·otp·2fa·인증" 같은 말은 버리고, 남은 낱말을 각 계정의 식별자·이메일·서비스 이름·별칭과 맞춰 점수를 매깁니다.
   흔한 서비스는 한국어·영어 이름이 내장돼 있습니다(구글/지메일/gmail, 깃허브/깃헙, 노션, 슬랙, 피그마 등, `src/otp/match.ts`).
   점수가 가장 높은 계정이 하나면 바로 코드, 동점이면 후보 버튼, 하나도 안 맞으면 전체 목록 버튼을 보여 줍니다.
2. **verification에게 넘기기** (선택, `OTP_RESOLVER_WEBHOOK_URL`을 정했을 때): 규칙으로 정하지 못한 입력은 같은 맥 미니의 Orca verification 봇에게 넘깁니다.

```
/otp 애매한 말 ─▶ 봇: 본인에게 "무슨 계정인지 알아보는 중이에요…"
                 └─▶ 웹훅 POST (OTP_RESOLVER_WEBHOOK_URL) ─▶ verification이 해석
verification ─▶ POST /api/v1/otp/resolve (Bearer OTP_RESOLVER_API_KEY)
                 └─▶ 봇: 코드를 계산해 그 사람에게만 보냄 ("… (verification 해석)")
웹훅 실패 → 바로 후보 버튼 · 5분 안에 답 없음 → 후보 버튼
```

웹훅 본문 (봇 → verification). 비밀키와 코드는 넣지 않습니다.

```json
{
  "request_id": "q3V0m3n1c3l0ng-random-id",
  "text": "<mailto:meonjaldan@gmail.com|meonjaldan@gmail.com> 로그인",
  "user_id": "U01234567",
  "user_name": "kim",
  "accounts": [
    { "id": "google", "account": "meonjaldan@gmail.com", "service": "Google", "aliases": [] },
    { "id": "github", "account": "meonjaldan@gmail.com", "service": "GitHub", "aliases": [] }
  ],
  "rule_candidates": ["google", "github"],
  "callback_url": "https://meonjaldan-bot.kkardy.dev/api/v1/otp/resolve"
}
```

verification이 하는 일: `text`를 읽고 `accounts` 중 하나를 골라 `callback_url`에 답합니다(5분 안에, 한 번만).

```bash
curl -s "$CALLBACK_URL" -H "Authorization: Bearer $OTP_RESOLVER_API_KEY" -H "Content-Type: application/json" \
  -d '{"request_id": "q3V0m3n1c3l0ng-random-id", "account_id": "github"}'
# 못 고르겠으면: {"request_id": "...", "account_id": null, "message": "어느 서비스인지 골라 주세요"}  (message는 300자까지, 선택)
```

| 상태 | `error` | 뜻 |
| --- | --- | --- |
| 200 | | `{"ok": true}`. 코드는 사용자에게만 가고 이 응답에는 들어 있지 않습니다 |
| 400 | `invalid_payload` / `unknown_account` | 형식 오류 / 목록에 없는 `account_id` (요청은 남아 있어 고쳐 보낼 수 있음) |
| 401 | `unauthorized` | 키가 없거나 틀림 (중계 API 키로는 안 됩니다) |
| 404 | `unknown_request` | 없거나, 이미 답했거나, 5분이 지난 `request_id` |
| 429 | `rate_limited` | 키당 1분 요청 수(`RATE_LIMIT_PER_MIN`) 초과 |

- 대기 중인 요청은 메모리에만 있어서 봇을 재시작하면 사라집니다. 그때는 다시 `/otp` 하면 됩니다.
- verification이 실수로 다른 계정을 골라도 코드는 명령을 입력한 본인에게만 갑니다. 권한은 명령을 입력할 때 확인합니다.

### 설정 (`.env`)

```
OTP_ACCOUNTS='{"google": {"account": "meonjaldan@gmail.com", "service": "Google", "secret": "abcd efgh ..."}, "github": {"account": "meonjaldan@gmail.com", "service": "GitHub", "secret": "..."}}'
OTP_ALLOWED_USERS=U01234567,U07654321   # (선택) 비우면 워크스페이스 멤버 누구나
OTP_LOG_CHANNEL=otp-log                  # (선택) 비공개 채널이면 채널 ID + 봇 초대
OTP_RESOLVER_WEBHOOK_URL=                # (선택) verification 웹훅 주소
OTP_RESOLVER_API_KEY=                    # (선택) verification이 resolve에 쓰는 키. openssl rand -hex 32. 웹훅 주소와 함께 넣기
PUBLIC_URL=                              # (선택) 이 봇의 외부 주소. 비우면 https://meonjaldan-bot.kkardy.dev
```

- `OTP_ACCOUNTS`는 **작은따옴표로 감싼 한 줄 JSON**입니다. 키(식별자)는 공백 없는 짧은 이름(`google`, `github`)으로 씁니다.
  - `secret`(필수): 서비스가 준 base32 키. 공백·소문자는 그대로 둬도 됩니다.
  - `account`, `service`(선택): 화면에 보여 주고 `/otp` 입력과 맞출 때 씁니다.
  - `aliases`(선택): 내장 이름 말고 더 쓰고 싶은 이름 목록. 예: `"aliases": ["회사메일"]`
  - 예전 형식 `{"meonjaldan": "키"}`도 그대로 동작합니다. 두 형식을 섞어도 됩니다.

### 새 서비스 MFA 추가하기 (계정 오너)

1. 그 서비스의 2단계 인증 설정에서 인증 앱(TOTP)을 추가합니다. QR 코드 대신 **키 보기**를 누릅니다
   (Google: 계정 > 보안 > 2단계 인증 > 인증 앱 > "스캔할 수 없나요?", GitHub: Settings > Password and authentication > Authenticator app > "setup key").
   - 같은 키를 오너 휴대폰 인증 앱에도 등록해 두면 오너도 계속 코드를 볼 수 있습니다.
2. 맥 미니 `~/meonjaldan-bot/.env`의 `OTP_ACCOUNTS`에 한 항목을 더합니다: `"github": {"account": "meonjaldan@gmail.com", "service": "GitHub", "secret": "<키>"}`
3. 봇을 재시작합니다: `launchctl kickstart -k gui/$(id -u)/dev.meonjaldan.bot`
   (새 커밋을 배포할 때는 `/deploy`도 재시작합니다.) `.env`가 잘못되면 봇이 시작하지 않고 `logs/err.log`에 이유가 남습니다(비밀키는 적지 않음).
4. Slack에서 `/otp github`로 받은 코드를 서비스의 등록 화면에 입력해 마칩니다.

- 비밀키를 가진 사람은 누구나 코드를 만들 수 있습니다. 비밀키를 Slack·PR·노션 등에 붙여 넣지 않습니다.
- 비밀키가 샜다고 의심되면 그 서비스에서 인증 앱을 다시 등록해 새 키를 받고 `.env`를 바꾼 뒤 재시작합니다.

## Slack 대화 보관 (`.archive/slack.db`)

공개 채널 대화를 맥 미니의 SQLite 파일 하나에 모읍니다. 따로 띄우는 서버는 없고, 다른 프로그램(slack-parser 등)은
`sqlite3` 명령으로 같은 파일을 **읽기만** 하면 됩니다.

- 위치: `~/meonjaldan-bot/.archive/slack.db` (`ARCHIVE_DB_PATH`로 바꿀 수 있음). `releases/` 밖이라 `/deploy`해도 그대로입니다.
- **매일 동기화 (정본)**: `ARCHIVE_HOUR`시(KST, 기본 4시). 그 시각에 봇이 꺼져 있었다면 그날 안에 켜졌을 때 합니다.
  1. 사용자 목록(`users.list`)과 공개 채널 목록(`conversations.list`)을 갱신합니다. 보관된 채널은 목록에만 남기고 받지 않습니다.
  2. 봇이 없는 공개 채널은 들어갑니다(`ARCHIVE_AUTO_JOIN`, 기본 켜짐). 채널에 "참여했습니다" 표시가 남습니다.
  3. 채널 글(`conversations.history`): 처음에는 가능한 전체 기록, 다음부터는 마지막으로 받은 글 이후 + 최근 `ARCHIVE_THREAD_DAYS`일(기본 30일)을 다시 받습니다.
     다시 받은 구간에서 사라진 글은 Slack에서 지운 글로 보고 삭제 표시합니다.
  4. 답글이 있는 스레드(`conversations.replies`): 새 답글이 생긴 스레드(부모 글이 오래됐어도)와 최근 N일 안의 스레드를 다시 받습니다.
  - Slack rate limit(429)은 `Retry-After`만큼 기다렸다 다시 합니다. 한 채널이 실패해도 다음 채널로 넘어가고, 그 채널은 다음 실행 때 같은 위치부터 다시 받습니다.
  - 봇의 다른 기능(메시지 올리기 등)과 Slack 요청 큐를 나눠 써서, 동기화가 rate limit에 걸려도 다른 기능은 멈추지 않습니다.
- **실시간 보강**: `message.channels` 이벤트로 봇이 들어가 있는 채널의 새 글·수정·삭제를 바로 반영합니다.
- **지운 글**: 줄은 남기되(`deleted = 1`) 본문과 원본 JSON은 지웁니다. 실수로 올렸다 지운 내용이 보관소에 남지 않게 하려는 것입니다.
- 비공개 채널과 DM은 권한(`groups:history` 등)이 없어서 받지 않습니다.
- 수동 실행 (맥 미니):
  ```bash
  cd ~/meonjaldan-bot/current && npm run archive                       # 지금 한 번
  cd ~/meonjaldan-bot/current && npm run archive -- --channel general  # 이 채널만
  ```
  끝나면 `동기화 끝 (12초) 채널 7개(...), 메시지 저장 403건(새 글 364), 스레드 35개, ...` 같은 요약을 출력합니다.
  봇의 매일 동기화와 겹치면 잠금 때문에 바로 끝납니다. 봇 쪽 로그는 `logs/out.log`의 `archive:` 줄입니다.

### 표

| 표 | 내용 |
| --- | --- |
| `messages` | 메시지 하나가 한 줄. `(channel_id, ts)`가 고유. `thread_ts`(스레드 답글이면 부모 ts), `user_id`, `bot_id`, `username`, `text`, `subtype`, `reply_count`, `latest_reply`, `edited_ts`, `deleted`, `posted_at`(unix 초), `permalink`, `raw`(Slack 원본 JSON) |
| `messages_fts` | `messages.text` 전문 검색(FTS5 `trigram`). 트리거로 자동 동기화. `rowid` = `messages.id` |
| `messages_view` | 읽기용 뷰. `channel_name`, `user_name`(표시 이름 → 실명 → 아이디), `posted_at_kst`(`YYYY-MM-DD HH:MM:SS`)를 붙임 |
| `channels` | `id`, `name`, `is_archived`, `is_member`, `topic`, `purpose` |
| `users` | `id`, `name`, `real_name`, `display_name`, `is_bot`, `deleted` |
| `sync_state` | 채널별 `last_ts`(마지막으로 받은 글), `last_synced_at` |
| `meta` | `team_url`, `daily_last_run`(마지막 매일 동기화 날짜) |

### 검색 예시 (`sqlite3`)

```bash
DB=~/meonjaldan-bot/.archive/slack.db
Q() { sqlite3 -readonly -cmd ".timeout 5000" -header -column "$DB" "$1"; }

# 1) 본문 검색 (3글자 이상은 FTS, 큰따옴표로 감싸면 구절 검색)
Q "SELECT v.channel_name, v.posted_at_kst, v.user_name, v.text, v.permalink
   FROM messages_fts f JOIN messages_view v ON v.id = f.rowid
   WHERE messages_fts MATCH '\"회의록\"' AND v.deleted = 0
   ORDER BY v.ts DESC LIMIT 20;"

# 1-1) 2글자 이하 단어는 trigram이 못 찾으니 LIKE
Q "SELECT channel_name, posted_at_kst, user_name, text FROM messages_view
   WHERE text LIKE '%회의%' AND deleted = 0 ORDER BY ts DESC LIMIT 20;"

# 2) 채널·기간 필터 (KST)
Q "SELECT posted_at_kst, user_name, text, reply_count, permalink FROM messages_view
   WHERE channel_name = 'general' AND deleted = 0
     AND posted_at_kst BETWEEN '2026-12-01' AND '2026-12-08'
     AND (thread_ts IS NULL OR thread_ts = ts)       -- 스레드 답글 빼고 채널 글만
   ORDER BY ts;"

# 3) 스레드 전체 (부모 + 답글). 채널 ID와 부모 ts로
Q "SELECT posted_at_kst, user_name, text FROM messages_view
   WHERE channel_id = 'C0123456789' AND (ts = '1765000000.000100' OR thread_ts = '1765000000.000100')
     AND deleted = 0
   ORDER BY ts;"
```

- `text`는 Slack 형식 그대로라 멘션은 `<@U…>`, 채널은 `<#C…|이름>`, 링크는 `<URL|글자>`로 들어 있습니다. 사람 이름은 `users`에서 찾습니다.
- 버튼·카드만 있는 메시지는 `text`가 대체 문구일 수 있습니다. 자세한 내용은 `raw`(JSON)의 `blocks`·`attachments`·`files`에 있습니다.

## 멘션 → slack-parser

봇을 멘션하면(`@meonjaldan-bot 지난주 회의 정리해 줘`) 맥 미니 `.env`의 `MENTION_WEBHOOK_URL`로 아래 JSON을 POST합니다.
답은 slack-parser가 중계 API(`POST /api/v1/messages`)에 `channel`과 `thread_ts`를 넣어 그 스레드에 올립니다. 이 봇은 AI를 부르지 않습니다.

```json
{
  "channel": "C0123456789",
  "channel_name": "general",
  "ts": "1765000000.000200",
  "thread_ts": "1765000000.000100",
  "user": "U0123456789",
  "user_name": "김먼잘",
  "text": "지난주 회의 정리해 줘",
  "raw_text": "<@U0BOT> 지난주 회의 정리해 줘",
  "permalink": "https://….slack.com/archives/C0123456789/p1765000000000200?thread_ts=…",
  "team": "T0123456789",
  "event_id": "Ev0123456789"
}
```

- `thread_ts`: 답을 달 스레드. 스레드 안에서 멘션했으면 그 부모 ts, 아니면 멘션한 메시지 ts 자체입니다.
- `text`는 봇 멘션을 뺀 본문, `raw_text`는 원문입니다. 이름·permalink를 못 구하면 그 필드는 빠집니다.
- 받았다는 표시로 원 메시지에 `:eyes:` 리액션을 답니다(`MENTION_ACK_REACTION`, 비우면 끔).
- `ping` 멘션은 기존 ping이 답하므로 넘기지 않습니다. 봇 자신의 글, Slack이 같은 이벤트를 다시 보낸 것도 넘기지 않습니다.
- 5초 안에 응답이 없거나 실패하면 `logs/out.log`에 `mention:` 로그만 남깁니다. 주소는 로그에 남기지 않습니다.
- `MENTION_WEBHOOK_URL`이 없으면 아무것도 하지 않습니다.

## 기능 추가하기 (팀원용)

코드를 main에 머지한 뒤 Slack에서 `/deploy` 하면 바로 쓸 수 있습니다.

1. `src/features/` 아래에 파일을 하나 만들고 `src/features/index.ts`에 한 줄 등록합니다. `ping.ts`가 가장 짧은 예시입니다.
   ```ts
   // src/features/hello.ts
   import type { App } from '@slack/bolt';
   export function registerHello(app: App): void {
     app.command('/hello', async ({ ack, respond }) => {
       await ack();
       await respond('안녕하세요!');
     });
   }
   ```
2. **새 슬래시 명령**을 만들었다면 `manifest.json`의 `features.slash_commands`에 같이 추가합니다
   (`url`은 다른 명령과 같은 `https://meonjaldan-bot.kkardy.dev/slack/events`).
   멘션·메시지·리액션 이벤트와 버튼은 이미 켜져 있어서 `manifest.json`을 고칠 필요가 없습니다.
3. PR → CI 통과 → main 머지 → Slack에서 `/deploy` → **[배포하기]**.
   배포가 끝나면 `manifest.json` 변경도 Slack 앱 설정에 자동으로 반영됩니다.

미리 켜 둔 것 (대부분의 기능은 Slack 설정을 바꾸지 않고 만들 수 있습니다)

| 종류 | 내용 |
| --- | --- |
| 권한 | 공개 채널 읽기·쓰기·참여, 멘션, DM, 리액션, 파일, 이모지, 사용자 정보 (`manifest.json`의 `oauth_config.scopes.bot`) |
| 이벤트 | `app_mention`, `message.channels`(봇이 들어가 있는 공개 채널), `message.im`, `reaction_added`, `member_joined_channel` |
| 버튼·모달 | Interactivity 켜짐 |

- 새 **권한(scope)** 이 필요하면 `manifest.json`에 추가해도 되지만, 그 권한은 워크스페이스 관리자가 앱을 다시 설치해야 켜집니다. 배포 스레드에 안내가 남습니다.
- `manifest.json`이 Slack 앱 설정의 원본입니다. Slack 설정 화면에서 직접 바꾼 내용은 다음 배포 때 `manifest.json` 내용으로 덮어써집니다.
- 자동 반영에는 맥 미니의 `~/meonjaldan-bot/.slack-config-token`(앱 설정 refresh token, 권한 600)이 필요합니다. 없으면 반영만 건너뜁니다.
  수동 반영: `zsh ~/meonjaldan-bot/deploy/deploy.sh --sync-manifest`

## 처음 설정

### 1. Slack 앱 만들기

1. https://api.slack.com/apps → **Create New App** → **Paste a manifest** → 먼잘단 워크스페이스 선택
2. 이 저장소의 `manifest.json` 내용을 붙여 넣고 만들기 → **Install to Workspace**
   (`/deploy` 슬래시 명령, 버튼(Interactivity), `commands` 권한이 함께 설정됩니다)
3. 값 두 개를 챙깁니다 (어디에도 커밋하지 않기)
   - **OAuth & Permissions** → Bot User OAuth Token (`xoxb-`) → `SLACK_BOT_TOKEN`
   - **Basic Information** → Signing Secret → `SLACK_SIGNING_SECRET`
4. 공개 채널에는 초대 없이 글을 올립니다. 비공개 채널에 올리려면 그 채널에서 `/invite @meonjaldan-bot`

### 2. 로컬 실행

```bash
npm ci
cp .env.example .env   # 값 채우기
openssl rand -hex 32   # RELAY_API_KEYS에 넣을 키 만들기 (호출하는 곳마다 하나씩)
npm run dev
curl http://127.0.0.1:4736/healthz
```

## 맥 미니에 배포

Cloudflare Tunnel로 외부에 연결하므로 **공유기 포트를 열 필요가 없습니다.** 서버는 `127.0.0.1`에만 열립니다.

### 한 줄 설치 (권장)

맥 미니 터미널에서 실행합니다. 코드 받기, 빌드, `.env` 만들기(Slack 값은 물어봄), launchd 등록, Cloudflare Tunnel 연결(확인 후, 설정 백업)까지 합니다. 업데이트할 때도 같은 명령을 다시 실행하면 됩니다.

```bash
curl -fsSL https://raw.githubusercontent.com/meonjal/meonjaldan-bot/main/deploy/install-macmini.sh | zsh
```

처음 설치하면 마지막에 **중계 API 키**를 한 번 보여 줍니다. 예약 작업 등 호출하는 쪽에 넣을 값입니다.

### 직접 설치

```bash
# 1) 코드 받기와 빌드 (releases/<커밋>에 빌드하고 current로 연결)
git clone https://github.com/<조직>/meonjaldan-bot.git ~/meonjaldan-bot
cd ~/meonjaldan-bot
cp .env.example .env && chmod 600 .env   # 값 채우기
mkdir -p logs
zsh deploy/deploy.sh --bootstrap

# 2) 항상 켜 두기 (launchd) + Slack /deploy용 배포 작업
for L in dev.meonjaldan.bot dev.meonjaldan.deploy; do
  sed "s#__REPO__#$HOME/meonjaldan-bot#g" deploy/$L.plist > ~/Library/LaunchAgents/$L.plist
  launchctl bootstrap gui/$(id -u) ~/Library/LaunchAgents/$L.plist
done
curl http://127.0.0.1:4736/healthz

# 3) 외부 주소 연결 (이미 쓰는 Cloudflare Tunnel에 호스트 추가)
#    deploy/cloudflared-ingress.example.yml 참고
cloudflared tunnel route dns <터널 이름> meonjaldan-bot.kkardy.dev
# ~/.cloudflared/config.yml ingress에 호스트 추가 후 cloudflared 재시작
#    원격 관리형 터널(--token으로 실행)이면 config.yml이 아니라 Cloudflare 대시보드나
#    API(cfd_tunnel configurations)에서 ingress를 추가한다. CLI로는 ingress를 고칠 수 없다.
curl https://meonjaldan-bot.kkardy.dev/healthz
```

업데이트: 평소에는 Slack에서 `/deploy`를 씁니다. Slack이 안 될 때는 맥 미니에서 설치 명령을 다시 실행하면 됩니다(현재 checkout을 릴리스로 빌드해 전환).

로그: `logs/out.log`, `logs/err.log`, `logs/deploy.log`

## 보안

- **비밀값은 `.env`에만** 둡니다. 저장소는 공개이므로 토큰·키를 코드, 이슈, PR에 절대 쓰지 않습니다.
- 중계 API는 **API 키**(32자 이상, 고정 시간 비교)가 맞을 때만 받습니다. 호출하는 곳마다 키를 따로 주면 하나만 폐기하기 쉽습니다.
- 중계 API는 **모든 공개 채널**에 올릴 수 있습니다(팀 결정: 단순하게 풀어 둠). 그래서 키가 새면 어느 공개 채널에든 글을 쓸 수 있으니 키 관리에 주의합니다.
- 키당 **1분 요청 수 제한**이 있어 도배를 막습니다.
- `MENTION_WEBHOOK_URL`도 비밀값입니다(주소만 알면 slack-parser를 깨울 수 있음). `.env`에만 둡니다.
- Slack 대화 보관 DB(`.archive/slack.db`)는 맥 미니 계정만 읽을 수 있게(권한 600) 만듭니다. 파일을 밖으로 복사하지 않습니다.
- `/slack/events`는 Bolt가 **Slack 서명**을 검증합니다.
- 키가 샜다고 의심되면: `.env`에서 그 키를 지우고 재시작 → 호출하는 쪽에 새 키 전달.
  Slack 토큰이 샜다면 Slack 앱 설정에서 **Revoke Tokens** 후 재설치.

## 개발

```bash
npm run typecheck
npm test
```
