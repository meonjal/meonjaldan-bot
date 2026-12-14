#!/bin/zsh
# 맥 미니에서 먼잘단 봇을 배포·되돌리는 스크립트.
#
#   deploy.sh               .deploy/request.json 요청을 처리한다 (Slack /deploy 버튼 → launchd dev.meonjaldan.deploy)
#   deploy.sh --bootstrap   지금 checkout(HEAD)으로 릴리스를 만들고 current를 바꾼다 (설치 스크립트용, 재시작·Slack 알림 없음)
#   deploy.sh --sync-manifest   지금 버전의 manifest.json을 Slack 앱 설정에 반영한다
#
# Slack 앱 설정 자동 반영: .slack-config-token 파일(앱 설정 refresh token)이 있으면, 배포가 성공할 때마다
# 그 버전의 manifest.json(슬래시 명령·이벤트·권한)을 Slack에 올린다. 코드에 기능과 manifest 항목을 함께
# 추가하고 /deploy 하면 Slack 쪽 설정까지 끝난다. 새 권한(scope)이 늘면 앱 재설치만 사람이 한다.
#
# 폴더 구조 ($MEONJALDAN_HOME, 기본 ~/meonjaldan-bot)
#   .env                비밀값 (릴리스마다 심볼릭 링크로 연결)
#   releases/<커밋>/     커밋마다 따로 빌드한 폴더 (REVISION 파일에 커밋 SHA)
#   current → releases/<커밋>    launchd가 실행하는 버전
#   previous → releases/<커밋>   직전 버전 (/deploy rollback 대상)
#   .deploy/            요청·잠금·기록(history)
#   .archive/slack.db   Slack 대화 보관 DB (봇이 만든다. 릴리스 밖이라 배포·되돌리기와 상관없이 유지)
#   logs/deploy.log     배포 로그
#
# 배포 순서: GitHub main 확인 → CI 성공 확인 → 새 폴더에 빌드 → current 전환·재시작 → healthz로 새 버전 확인
#            → 실패하면 직전 버전으로 자동 복귀. 지금 돌고 있는 폴더는 건드리지 않는다.

set -u -o pipefail
export PATH="/opt/homebrew/bin:/usr/local/bin:/usr/bin:/bin:/usr/sbin:/sbin"
if [ -s "$HOME/.nvm/nvm.sh" ]; then set +u; source "$HOME/.nvm/nvm.sh" >/dev/null; set -u; fi

APP="${MEONJALDAN_HOME:-$HOME/meonjaldan-bot}"
REL="$APP/releases"
STATE="$APP/.deploy"
LOG="$APP/logs/deploy.log"
BOT_LABEL="dev.meonjaldan.bot"
REPO_SLUG="${GITHUB_REPO:-meonjal/meonjaldan-bot}"
SLACK_APP_ID="${SLACK_APP_ID:-A0CPCA1RU95}"
KEEP_RELEASES=5
mkdir -p "$REL" "$STATE" "$APP/logs"

PORT=$(grep -E '^PORT=' "$APP/.env" 2>/dev/null | cut -d= -f2)
PORT=${PORT:-4736}

log() { print -r -- "[$(date '+%F %T')] $*" >> "$LOG"; }

# ---------------------------------------------------------------- Slack 알림 (요청에 채널이 있을 때만)
REQ_CHANNEL="" REQ_THREAD="" REQ_USER=""
notify() { # notify <mrkdwn 텍스트>
  log "notify: ${1%%$'\n'*}"
  [ -n "$REQ_CHANNEL" ] || return 0
  SLACK_TOKEN="$(grep -E '^SLACK_BOT_TOKEN=' "$APP/.env" | cut -d= -f2-)" \
  CH="$REQ_CHANNEL" TS="$REQ_THREAD" TEXT="$1" python3 -I -c '
import json, os, urllib.request
b = {"channel": os.environ["CH"], "text": os.environ["TEXT"], "unfurl_links": False}
if os.environ.get("TS"): b["thread_ts"] = os.environ["TS"]
r = urllib.request.Request("https://slack.com/api/chat.postMessage", data=json.dumps(b).encode(),
    headers={"Authorization": "Bearer " + os.environ["SLACK_TOKEN"], "Content-Type": "application/json; charset=utf-8"})
res = json.load(urllib.request.urlopen(r, timeout=15))
if not res.get("ok"): print("slack error:", res.get("error"))
' >> "$LOG" 2>&1 || log "Slack 알림 실패"
}

link() { print -r -- "<https://github.com/$REPO_SLUG/commit/$1|${1[1,7]}>"; }

# ---------------------------------------------------------------- 잠금 (한 번에 하나만)
LOCK="$STATE/lock"
acquire_lock() {
  if mkdir "$LOCK" 2>/dev/null; then print $$ > "$LOCK/pid"; return 0; fi
  local pid; pid=$(cat "$LOCK/pid" 2>/dev/null)
  if [ -n "$pid" ] && kill -0 "$pid" 2>/dev/null; then return 1; fi
  rm -rf "$LOCK" && mkdir "$LOCK" 2>/dev/null && print $$ > "$LOCK/pid"
}

# ---------------------------------------------------------------- 도우미
link_sha() { # link_sha current|previous → 커밋 SHA (없으면 빈 값)
  [ -L "$APP/$1" ] || return 0
  local v; v=$(basename "$(readlink "$APP/$1")")
  [[ "$v" =~ '^[0-9a-f]{40}$' ]] && print -r -- "$v"
}

ci_ok() { # GitHub Actions 결과가 모두 성공이면 0
  curl -fsS -m 15 -H 'Accept: application/vnd.github+json' -H 'User-Agent: meonjaldan-deploy' \
    "https://api.github.com/repos/$REPO_SLUG/commits/$1/check-runs" 2>>"$LOG" | python3 -I -c '
import json, sys
runs = json.load(sys.stdin).get("check_runs", [])
ok = runs and all(r["status"] == "completed" and r["conclusion"] in ("success", "skipped", "neutral") for r in runs)
sys.exit(0 if ok else 1)'
}

BUILD_LOG="$STATE/last-build.log"
build_release() { # build_release <sha> — releases/<sha>에 빌드 (이미 있으면 그대로 사용)
  local sha=$1 dir="$REL/$1" tmp="$REL/.tmp-$1"
  [ -f "$dir/.ready" ] && { log "릴리스 재사용: $sha"; return 0; }
  rm -rf "$tmp" && mkdir -p "$tmp"
  : > "$BUILD_LOG"
  {
    git -C "$APP" archive "$sha" | tar -x -C "$tmp" &&
    print -r -- "$sha" > "$tmp/REVISION" &&
    ln -s ../../.env "$tmp/.env" &&
    (cd "$tmp" && npm ci --ignore-scripts --no-audit --no-fund && npm run build)
  } >> "$BUILD_LOG" 2>&1
  local rc=$?
  cat "$BUILD_LOG" >> "$LOG"
  if [ $rc -ne 0 ]; then rm -rf "$tmp"; return 1; fi
  touch "$tmp/.ready" && rm -rf "$dir" && mv "$tmp" "$dir"
}

switch_to() { # switch_to <sha> — current를 바꾸고 봇 재시작
  ln -sfh "releases/$1" "$APP/current"
  launchctl kickstart -k "gui/$(id -u)/$BOT_LABEL" >> "$LOG" 2>&1
}

healthy() { # healthy <sha> — 30초 안에 healthz가 그 버전을 돌려주면 0
  local i v
  for i in {1..30}; do
    v=$(curl -fsS -m 3 "http://127.0.0.1:$PORT/healthz" 2>/dev/null |
      python3 -I -c 'import json,sys; print(json.load(sys.stdin).get("version",""))' 2>/dev/null)
    [ "$v" = "$1" ] && return 0
    sleep 1
  done
  return 1
}

prune() { # 최근 릴리스 몇 개와 current·previous만 남긴다
  local cur prev n=0 d
  cur=$(link_sha current); prev=$(link_sha previous)
  for d in $(ls -t "$REL" 2>/dev/null); do
    [[ "$d" == .* ]] && continue
    n=$((n + 1))
    [ "$d" = "$cur" ] || [ "$d" = "$prev" ] || [ $n -le $KEEP_RELEASES ] && continue
    rm -rf "$REL/$d" && log "오래된 릴리스 삭제: $d"
  done
}

MANIFEST_TOKEN="$APP/.slack-config-token"
sync_manifest() { # sync_manifest <sha> — 그 릴리스의 manifest.json을 Slack 앱 설정에 반영 (바뀐 경우만)
  local f="$REL/$1/manifest.json" out
  [ -f "$MANIFEST_TOKEN" ] || { log "manifest 반영 생략: 토큰 파일 없음"; return 0; }
  [ -f "$f" ] || return 0
  local h; h=$(shasum -a 256 "$f" | cut -d' ' -f1)
  [ "$h" = "$(cat "$STATE/manifest.sha256" 2>/dev/null)" ] && { log "manifest 변경 없음"; return 0; }
  out=$(APP_ID="$SLACK_APP_ID" TOKEN_FILE="$MANIFEST_TOKEN" python3 -I - "$f" 2>>"$LOG" <<'PY'
import json, os, sys, urllib.parse, urllib.request

def call(method, data, token=None):
    h = {"Content-Type": "application/x-www-form-urlencoded"}
    if token: h["Authorization"] = "Bearer " + token
    r = urllib.request.Request("https://slack.com/api/" + method, data=urllib.parse.urlencode(data).encode(), headers=h)
    return json.load(urllib.request.urlopen(r, timeout=20))

tf = os.environ["TOKEN_FILE"]
rot = call("tooling.tokens.rotate", {"refresh_token": open(tf).read().strip()})
if not rot.get("ok"):
    print("FAIL 토큰 갱신 실패(" + str(rot.get("error")) + ")"); sys.exit(0)
tmp = tf + ".tmp"   # refresh token은 한 번 쓰면 바뀐다. 바로 저장한다.
with open(os.open(tmp, os.O_WRONLY | os.O_CREAT | os.O_TRUNC, 0o600), "w") as fh: fh.write(rot["refresh_token"])
os.replace(tmp, tf)

manifest = json.dumps(json.load(open(sys.argv[1])), ensure_ascii=False)
app = os.environ["APP_ID"]
v = call("apps.manifest.validate", {"app_id": app, "manifest": manifest}, rot["token"])
if not v.get("ok"):
    errs = "; ".join("%s %s" % (e.get("pointer", ""), e.get("message", "")) for e in v.get("errors", []))
    print("FAIL manifest.json 오류: " + (errs or str(v.get("error")))); sys.exit(0)
u = call("apps.manifest.update", {"app_id": app, "manifest": manifest}, rot["token"])
if not u.get("ok"):
    print("FAIL 반영 실패(" + str(u.get("error")) + ")"); sys.exit(0)
print("OK_SCOPES" if u.get("permissions_updated") else "OK")
PY
)
  log "manifest 반영 결과: $out"
  case "$out" in
    OK) print "$h" > "$STATE/manifest.sha256"; notify ":gear: 먼잘단 봇 Slack 앱 설정(manifest.json)도 반영했어요." ;;
    OK_SCOPES) print "$h" > "$STATE/manifest.sha256"
      notify ":warning: 먼잘단 봇 Slack 앱 설정을 반영했는데 권한 목록이 바뀌었어요. 워크스페이스 관리자가 https://api.slack.com/apps/$SLACK_APP_ID/install-on-team 에서 앱을 다시 설치해야 바뀐 권한이 적용돼요." ;;
    FAIL*) notify ":warning: 먼잘단 봇 배포는 됐지만 Slack 앱 설정 반영은 실패했어요: ${out#FAIL }" ;;
    *) notify ":warning: 먼잘단 봇 배포는 됐지만 Slack 앱 설정 반영 결과를 알 수 없어요. logs/deploy.log를 확인해 주세요." ;;
  esac
}

fail() { notify ":x: [먼잘단 봇] $1"; exit 1; }

build_tail() { tail -n 15 "$BUILD_LOG" | sed 's/```//g'; }

# ---------------------------------------------------------------- --bootstrap (설치 스크립트)
if [ "${1:-}" = "--bootstrap" ]; then
  acquire_lock || { print "다른 배포가 진행 중입니다." >&2; exit 1; }
  trap 'rm -rf "$LOCK"' EXIT
  SHA=$(git -C "$APP" rev-parse HEAD) || exit 1
  log "bootstrap: $SHA"
  build_release "$SHA" || { tail -n 30 "$BUILD_LOG" >&2; exit 1; }
  CUR=$(link_sha current)
  if [ "$CUR" != "$SHA" ]; then
    [ -n "$CUR" ] && ln -sfh "releases/$CUR" "$APP/previous"
    ln -sfh "releases/$SHA" "$APP/current"
    print "$(date +%s) $SHA install" >> "$STATE/history"
  fi
  prune
  exit 0
fi

# ---------------------------------------------------------------- --sync-manifest (수동)
if [ "${1:-}" = "--sync-manifest" ]; then
  acquire_lock || { print "다른 배포가 진행 중입니다." >&2; exit 1; }
  trap 'rm -rf "$LOCK"' EXIT
  CUR=$(link_sha current); [ -n "$CUR" ] || { print "current 릴리스가 없습니다." >&2; exit 1; }
  rm -f "$STATE/manifest.sha256"
  notify() { log "notify: $1"; print -r -- "$1"; }
  sync_manifest "$CUR"
  exit 0
fi

# ---------------------------------------------------------------- Slack 요청 처리
REQ="$STATE/request.json"
[ -f "$REQ" ] || { log "요청 파일이 없어 종료"; exit 0; }
if ! acquire_lock; then log "다른 배포가 진행 중이라 이번 요청은 대기"; exit 0; fi
trap 'rm -rf "$LOCK"' EXIT

eval "$(python3 -I -c '
import json, re, shlex, sys
d = json.load(open(sys.argv[1]))
rules = {"action": r"deploy|rollback", "sha": r"[0-9a-f]{40}", "user": r"[UW][A-Z0-9]+",
         "channel": r"[CG][A-Z0-9]+", "thread": r"[0-9]+\.[0-9]+"}
for k, pat in rules.items():
    v = str(d.get(k, ""))
    if not re.fullmatch(pat, v): v = ""
    print("REQ_%s=%s" % (k.upper(), shlex.quote(v)))
' "$REQ")"
rm -f "$REQ"
[ -n "$REQ_ACTION" ] && [ -n "$REQ_SHA" ] || fail "요청 형식이 올바르지 않아요."
log "요청: $REQ_ACTION $REQ_SHA by $REQ_USER"

STARTED=$(date +%s)
CUR=$(link_sha current)

if [ "$REQ_ACTION" = "rollback" ]; then
  PREV=$(link_sha previous)
  [ -n "$PREV" ] && [ "$PREV" = "$REQ_SHA" ] && [ -f "$REL/$PREV/.ready" ] || fail "되돌릴 이전 버전이 없어요."
  switch_to "$PREV"
  if healthy "$PREV"; then
    [ -n "$CUR" ] && ln -sfh "releases/$CUR" "$APP/previous"
    print "$(date +%s) $PREV $REQ_USER" >> "$STATE/history"
    notify ":white_check_mark: 먼잘단 봇 되돌리기 완료: $(link "$PREV") ($(( $(date +%s) - STARTED ))초)"
    sync_manifest "$PREV"
    exit 0
  fi
  [ -n "$CUR" ] && switch_to "$CUR" && healthy "$CUR" &&
    fail "이전 버전이 정상적으로 뜨지 않아 원래 버전 $(link "$CUR")(으)로 돌아왔어요."
  fail "되돌리기에 실패했고 원래 버전도 뜨지 않아요. 맥 미니에서 logs/err.log를 확인해 주세요."
fi

# deploy
git -C "$APP" fetch -q origin main >> "$LOG" 2>&1 || fail "GitHub에서 코드를 받지 못했어요."
git -C "$APP" merge-base --is-ancestor "$REQ_SHA" origin/main 2>/dev/null || fail "main 브랜치에 없는 커밋이라 배포하지 않았어요."
ci_ok "$REQ_SHA" || fail "CI가 통과하지 않은 커밋이라 배포하지 않았어요."
[ "$REQ_SHA" = "$CUR" ] && { notify "먼잘단 봇은 이미 이 버전이 돌고 있어요: $(link "$REQ_SHA")"; exit 0; }

build_release "$REQ_SHA" || fail "빌드에 실패해서 배포하지 않았어요. 지금 버전은 그대로예요.
\`\`\`
$(build_tail)
\`\`\`"

switch_to "$REQ_SHA"
if healthy "$REQ_SHA"; then
  [ -n "$CUR" ] && ln -sfh "releases/$CUR" "$APP/previous"
  print "$(date +%s) $REQ_SHA $REQ_USER" >> "$STATE/history"
  git -C "$APP" merge --ff-only -q "$REQ_SHA" >> "$LOG" 2>&1 || log "checkout fast-forward 생략"
  prune
  notify ":white_check_mark: 먼잘단 봇 배포 완료: $(link "$REQ_SHA") ($(( $(date +%s) - STARTED ))초)"
  sync_manifest "$REQ_SHA"
  exit 0
fi

ERR_TAIL=$(tail -n 15 "$APP/logs/err.log" 2>/dev/null | grep -viE 'xox[a-z]-|secret|token' | sed 's/```//g')
if [ -n "$CUR" ]; then
  switch_to "$CUR"
  if healthy "$CUR"; then
    fail "새 버전이 정상적으로 뜨지 않아 이전 버전 $(link "$CUR")(으)로 되돌렸어요.
\`\`\`
${ERR_TAIL:-오류 로그 없음}
\`\`\`"
  fi
fi
fail "새 버전이 뜨지 않았고 이전 버전으로도 돌아가지 못했어요. 맥 미니에서 logs/err.log를 확인해 주세요."
