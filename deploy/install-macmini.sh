#!/bin/zsh
# meonjaldan-bot 맥 미니 설치·업데이트 스크립트
#
#   curl -fsSL https://raw.githubusercontent.com/meonjal/meonjaldan-bot/main/deploy/install-macmini.sh | zsh
#
# 하는 일
#   1. 코드 받기(처음) 또는 최신으로 받기(이미 있으면)
#   2. releases/<커밋> 폴더에 빌드하고 current로 연결 (deploy/deploy.sh --bootstrap)
#   3. .env가 없으면 Slack 값을 물어 만들고, 중계 API 키를 새로 만든다
#   4. launchd에 등록해 항상 켜 두기 (이미 있으면 재시작) + Slack /deploy용 배포 작업 등록
#   5. Cloudflare Tunnel에 주소 연결 (확인 후에만, 설정 파일은 백업)
#
# 다시 실행해도 안전하다. 기존 .env는 건드리지 않는다.

set -eu -o pipefail

REPO_URL="${MEONJALDAN_REPO_URL:-https://github.com/meonjal/meonjaldan-bot.git}"
REPO_DIR="${MEONJALDAN_DIR:-$HOME/meonjaldan-bot}"
LABEL="dev.meonjaldan.bot"
DEPLOY_LABEL="dev.meonjaldan.deploy"
DEFAULT_HOSTNAME="meonjaldan-bot.kkardy.dev"
DEFAULT_PORT=4736

say()  { print -P "%F{cyan}▶%f $*"; }
ok()   { print -P "%F{green}✓%f $*"; }
warn() { print -P "%F{yellow}!%f $*"; }
die()  { print -P "%F{red}✗%f $*" >&2; exit 1; }

# curl | zsh 로 실행하면 표준 입력이 스크립트라서, 질문은 터미널(/dev/tty)에서 받는다.
ask() { # ask <변수> <질문> [기본값]
  local __var=$1 __q=$2 __def=${3:-} __ans
  if [ -n "$__def" ]; then print -n "$__q [$__def]: " > /dev/tty; else print -n "$__q: " > /dev/tty; fi
  read -r __ans < /dev/tty || true
  typeset -g "$__var=${__ans:-$__def}"
}
# 새로 만든 중계 API 키는 서버 시작이 실패해도 잃어버리지 않게 꼭 보여 준다.
show_new_key() {
  [ -n "${NEW_API_KEY:-}" ] || return 0
  print
  print -P "%F{yellow}중계 API 키 (예약 작업에 넣을 값, 지금 한 번만 보여 줍니다):%f"
  print "  $NEW_API_KEY"
}
ask_secret() { # ask_secret <변수> <질문>
  local __var=$1 __q=$2 __ans
  print -n "$__q (입력 내용은 보이지 않아요): " > /dev/tty
  read -rs __ans < /dev/tty || true
  print > /dev/tty
  typeset -g "$__var=$__ans"
}

export PATH="/opt/homebrew/bin:/usr/local/bin:$PATH"
if [ -s "$HOME/.nvm/nvm.sh" ]; then set +u; source "$HOME/.nvm/nvm.sh" >/dev/null; set -u; fi

# ---------------------------------------------------------------- 0. 준비물
command -v git >/dev/null || die "git이 없습니다. xcode-select --install 후 다시 실행하세요."
if ! command -v node >/dev/null; then
  die "node가 없습니다. brew install node@22 (또는 nvm install 22) 후 다시 실행하세요."
fi
# Slack 대화 보관이 쓰는 node:sqlite는 22.13부터 별도 옵션 없이 쓸 수 있다.
node -e 'const [a,b]=process.versions.node.split(".").map(Number); process.exit(a>22||(a===22&&b>=13)?0:1)' ||
  die "Node.js 22.13 이상이 필요합니다 (지금 $(node -v)). brew upgrade node@22 (또는 nvm install 22) 후 다시 실행하세요."
ok "node $(node -v), git 확인"

# ---------------------------------------------------------------- 1. 코드
if [ -d "$REPO_DIR/.git" ]; then
  say "최신 코드 받는 중: $REPO_DIR"
  git -C "$REPO_DIR" pull --ff-only
else
  [ -e "$REPO_DIR" ] && die "$REPO_DIR 가 이미 있지만 git 저장소가 아닙니다. 옮기거나 MEONJALDAN_DIR로 다른 경로를 지정하세요."
  say "코드 받는 중: $REPO_URL → $REPO_DIR"
  git clone "$REPO_URL" "$REPO_DIR"
fi
cd "$REPO_DIR"

# ---------------------------------------------------------------- 2. 빌드
say "빌드 중 (releases/$(git rev-parse --short HEAD))"
mkdir -p logs
chmod +x deploy/run.sh deploy/deploy.sh
MEONJALDAN_HOME="$REPO_DIR" zsh deploy/deploy.sh --bootstrap || die "빌드에 실패했습니다. $REPO_DIR/logs/deploy.log 를 확인하세요."
ok "빌드 완료"

# ---------------------------------------------------------------- 3. .env
NEW_API_KEY=""
if [ -f .env ]; then
  ok ".env가 이미 있어 그대로 둡니다"
else
  say ".env 만들기 — Slack 앱 설정 화면에서 값을 복사해 붙여 넣으세요"
  print "  · Bot User OAuth Token: api.slack.com/apps → 먼잘단 봇 → OAuth & Permissions" > /dev/tty
  print "  · Signing Secret:      api.slack.com/apps → 먼잘단 봇 → Basic Information" > /dev/tty
  ask_secret SLACK_BOT_TOKEN "SLACK_BOT_TOKEN (xoxb-…)"
  [[ "$SLACK_BOT_TOKEN" == xoxb-* ]] || die "xoxb-로 시작하는 토큰이 아닙니다."
  ask_secret SLACK_SIGNING_SECRET "SLACK_SIGNING_SECRET"
  [ -n "$SLACK_SIGNING_SECRET" ] || die "Signing Secret이 비어 있습니다."
  NEW_API_KEY=$(openssl rand -hex 32)
  umask 077
  cat > .env <<EOF
SLACK_BOT_TOKEN=$SLACK_BOT_TOKEN
SLACK_SIGNING_SECRET=$SLACK_SIGNING_SECRET
RELAY_API_KEYS=$NEW_API_KEY
PORT=$DEFAULT_PORT
HOST=127.0.0.1
RATE_LIMIT_PER_MIN=60
LOG_LEVEL=info
EOF
  chmod 600 .env
  unset SLACK_BOT_TOKEN SLACK_SIGNING_SECRET
  ok ".env 생성 (권한 600)"
fi

# ---------------------------------------------------------------- 4. launchd
say "launchd 등록"
mkdir -p "$HOME/Library/LaunchAgents"
for L in "$LABEL" "$DEPLOY_LABEL"; do
  P="$HOME/Library/LaunchAgents/$L.plist"
  sed "s#__REPO__#$REPO_DIR#g" "deploy/$L.plist" > "$P"
  launchctl bootout "gui/$(id -u)/$L" 2>/dev/null || true
  # bootout은 비동기라, 완전히 내려간 뒤에 다시 올려야 "Bootstrap failed: 5"가 나지 않는다.
  for i in {1..15}; do launchctl print "gui/$(id -u)/$L" >/dev/null 2>&1 || break; sleep 1; done
  launchctl bootstrap "gui/$(id -u)" "$P"
done
launchctl enable "gui/$(id -u)/$LABEL"

say "서버 시작 확인 중"
PORT_NUM=$(grep -E '^PORT=' .env | cut -d= -f2 || true)
PORT_NUM=${PORT_NUM:-$DEFAULT_PORT}
for i in {1..20}; do
  if curl -fsS "http://127.0.0.1:$PORT_NUM/healthz" >/dev/null 2>&1; then
    ok "서버 동작 중: http://127.0.0.1:$PORT_NUM"
    break
  fi
  sleep 1
  if [ "$i" -eq 20 ]; then
    warn "서버가 응답하지 않습니다. 로그를 확인하세요:"
    tail -n 20 logs/err.log 2>/dev/null || true
    show_new_key
    exit 1
  fi
done

# ---------------------------------------------------------------- 5. Cloudflare Tunnel
CF_CONFIG="$HOME/.cloudflared/config.yml"
PUBLIC_URL=""
if ! command -v cloudflared >/dev/null; then
  warn "cloudflared가 없어 외부 주소 연결은 건너뜁니다 (deploy/cloudflared-ingress.example.yml 참고)."
elif [ ! -f "$CF_CONFIG" ]; then
  warn "$CF_CONFIG 가 없어 외부 주소 연결은 건너뜁니다 (deploy/cloudflared-ingress.example.yml 참고)."
else
  ask CF_HOSTNAME "외부에서 쓸 주소" "$DEFAULT_HOSTNAME"
  # 원격 관리형 터널(Cloudflare 대시보드·API로 ingress 관리)에 이미 붙어 있으면 config.yml을 건드리지 않는다.
  if curl -fsS -m 5 "https://$CF_HOSTNAME/healthz" >/dev/null 2>&1; then
    ok "$CF_HOSTNAME 은(는) 이미 연결돼 있습니다"
  elif grep -q "hostname: *$CF_HOSTNAME" "$CF_CONFIG"; then
    ok "$CF_HOSTNAME 은(는) 이미 터널 설정에 있습니다"
  else
    ask CF_OK "$CF_CONFIG 에 $CF_HOSTNAME → 127.0.0.1:$PORT_NUM 을 추가할까요? (백업을 만든 뒤 수정) y/N" "N"
    if [[ "$CF_OK" == [yY]* ]]; then
      BACKUP="$CF_CONFIG.bak.$(date +%Y%m%d%H%M%S)"
      cp "$CF_CONFIG" "$BACKUP"
      # 마지막 catch-all(- service: http_status:404) 바로 위에 넣는다.
      awk -v host="$CF_HOSTNAME" -v port="$PORT_NUM" '
        /^[[:space:]]*-[[:space:]]*service:[[:space:]]*http_status:404/ && !done {
          match($0, /^[[:space:]]*/); ind = substr($0, 1, RLENGTH)
          print ind "- hostname: " host
          print ind "  service: http://127.0.0.1:" port
          done = 1
        }
        { print }
        END { if (!done) exit 3 }
      ' "$BACKUP" > "$CF_CONFIG" || { cp "$BACKUP" "$CF_CONFIG"; die "config.yml에서 http_status:404 줄을 찾지 못해 원래대로 되돌렸습니다. 직접 추가해 주세요."; }
      ok "터널 설정에 추가 (백업: $BACKUP)"
      TUNNEL_ID=$(awk '/^tunnel:/ {print $2; exit}' "$CF_CONFIG")
      if [ -n "$TUNNEL_ID" ]; then
        cloudflared tunnel route dns "$TUNNEL_ID" "$CF_HOSTNAME" || warn "DNS 연결이 실패했습니다. 이미 있으면 무시해도 됩니다."
      fi
      if command -v brew >/dev/null && brew services list 2>/dev/null | grep -q '^cloudflared'; then
        brew services restart cloudflared
      else
        warn "cloudflared를 재시작해 주세요 (실행 방식에 맞게: launchctl kickstart 또는 터널 프로세스 재시작)."
      fi
    else
      warn "터널 설정은 건너뜁니다."
    fi
  fi
  PUBLIC_URL="https://$CF_HOSTNAME"
  sleep 3
  if curl -fsS "$PUBLIC_URL/healthz" >/dev/null 2>&1; then
    ok "외부 주소 동작: $PUBLIC_URL/healthz"
  else
    warn "아직 $PUBLIC_URL/healthz 가 응답하지 않습니다. DNS가 퍼지는 데 1~2분 걸릴 수 있어요."
  fi
fi

# ---------------------------------------------------------------- 끝
print
ok "설치 완료"
[ -n "$PUBLIC_URL" ] && print "  서버 주소: $PUBLIC_URL"
show_new_key
print "  로그: $REPO_DIR/logs/   업데이트: 이 명령을 다시 실행"
