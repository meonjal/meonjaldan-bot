import { loadConfig } from '../config';
import { openArchive } from './db';
import { archiveWebClient, slackArchiveApi } from './slack';
import { acquireSyncLock, summaryLine, syncArchive } from './sync';

/**
 * Slack 대화 보관을 지금 한 번 실행한다 (맥 미니에서 수동 실행용).
 *
 *   cd ~/meonjaldan-bot/current && npm run archive
 *   npm run archive -- --channel general,reference    이 채널만
 *
 * 봇의 매일 동기화와 겹치면 잠금 때문에 바로 끝난다(종료 코드 2).
 * 일부 채널이 실패하면 요약에 남기고 종료 코드 1로 끝난다.
 */

const USAGE = `사용법: npm run archive -- [--channel 이름,이름]
  --once              한 번 동기화하고 끝낸다 (기본 동작)
  --channel <목록>    이 채널(이름이나 ID, 쉼표 구분)만 받는다`;

export function parseArgs(argv: string[]): { only?: string[]; help: boolean } {
  let only: string[] | undefined;
  let help = false;
  for (let i = 0; i < argv.length; i++) {
    const a = argv[i];
    if (a === '--once') continue;
    if (a === '--help' || a === '-h') help = true;
    else if (a === '--channel' || a.startsWith('--channel=')) {
      const v = a.includes('=') ? a.slice(a.indexOf('=') + 1) : argv[++i];
      if (!v) throw new Error('--channel 뒤에 채널 이름을 적어 주세요');
      only = [...(only ?? []), ...v.split(',').map((s) => s.trim()).filter(Boolean)];
    } else throw new Error(`알 수 없는 옵션: ${a}`);
  }
  return { only, help };
}

async function main(): Promise<number> {
  let args;
  try {
    args = parseArgs(process.argv.slice(2));
  } catch (err) {
    console.error(`${(err as Error).message}\n${USAGE}`);
    return 64;
  }
  if (args.help) {
    console.log(USAGE);
    return 0;
  }

  const config = loadConfig();
  if (!config.archive) {
    console.error('ARCHIVE_ENABLED=false라 실행하지 않습니다');
    return 1;
  }
  const ac = config.archive;
  const release = acquireSyncLock(ac.dbPath);
  if (!release) {
    console.error('다른 동기화(봇의 매일 동기화 등)가 진행 중입니다. 끝난 뒤 다시 실행해 주세요.');
    return 2;
  }
  const db = openArchive(ac.dbPath);
  try {
    console.log(`archive: ${ac.dbPath} 동기화 시작${args.only ? ` (채널: ${args.only.join(', ')})` : ''}`);
    const slack = slackArchiveApi(archiveWebClient(config.slackBotToken), { log: (m) => console.log(m) });
    const summary = await syncArchive(db, slack, {
      autoJoin: ac.autoJoin,
      threadDays: ac.threadDays,
      only: args.only,
      log: (m) => console.log(m),
    });
    console.log(summaryLine(summary));
    for (const f of summary.failures) console.log(`  실패 ${f.target}: ${f.error}`);
    console.log(
      `archive: DB 전체 채널 ${db.count('channels')}개, 메시지 ${db.count('messages')}건, 사용자 ${db.count('users')}명`,
    );
    return summary.failures.length ? 1 : 0;
  } finally {
    db.close();
    release();
  }
}

if (require.main === module) {
  main().then(
    (code) => process.exit(code),
    (err) => {
      console.error(`archive: 실패 ${(err as { data?: { error?: string } }).data?.error ?? (err as Error).message}`);
      process.exit(1);
    },
  );
}
