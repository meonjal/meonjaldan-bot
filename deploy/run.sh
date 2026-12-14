#!/bin/zsh
# launchd가 실행하는 시작 스크립트. 저장소 루트의 .env를 읽어 서버를 띄운다.
set -euo pipefail

cd "$(dirname "$0")/.."

# launchd는 로그인 셸 PATH를 모르므로 흔한 node 위치를 직접 더한다 (Homebrew, nvm).
export PATH="/opt/homebrew/bin:/usr/local/bin:$PATH"
if [ -s "$HOME/.nvm/nvm.sh" ]; then
  set +u; source "$HOME/.nvm/nvm.sh" >/dev/null; set -u
fi

if [ ! -f .env ]; then
  echo ".env가 없습니다. .env.example을 복사해 채워 주세요." >&2
  exit 1
fi

# node:sqlite(Slack 대화 보관)는 Node 22에서 "실험 기능" 경고를 띄운다. 동작에는 문제가 없어 경고만 끈다.
exec node --env-file=.env --disable-warning=ExperimentalWarning dist/index.js
