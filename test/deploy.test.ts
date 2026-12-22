import { mkdtempSync, mkdirSync, readFileSync, symlinkSync, writeFileSync } from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { describe, expect, it } from 'vitest';
import { loadConfig } from '../src/config';
import {
  deployBlocks,
  parseSubcommand,
  readDeployState,
  rollbackBlocks,
  summarizeChecks,
  writeRequest,
} from '../src/features/deploy';
import { readRevision } from '../src/version';

const A = 'a'.repeat(40);
const B = 'b'.repeat(40);
const REPO = 'meonjal/meonjaldan-bot';
const head = { sha: B, subject: '새 기능 <추가>', author: 'teammate' };

const hasButton = (blocks: Record<string, unknown>[]) => blocks.some((b) => b.type === 'actions');

describe('parseSubcommand', () => {
  it('빈 값은 배포, status·rollback은 한글도 받는다', () => {
    expect(parseSubcommand('')).toBe('deploy');
    expect(parseSubcommand(' Status ')).toBe('status');
    expect(parseSubcommand('되돌리기')).toBe('rollback');
    expect(parseSubcommand('main')).toBe('help');
  });
});

describe('summarizeChecks', () => {
  it('하나라도 안 끝났으면 pending, 실패가 있으면 failure', () => {
    expect(summarizeChecks([])).toBe('none');
    expect(summarizeChecks([{ status: 'in_progress', conclusion: null }])).toBe('pending');
    expect(summarizeChecks([{ status: 'completed', conclusion: 'success' }])).toBe('success');
    expect(
      summarizeChecks([
        { status: 'completed', conclusion: 'success' },
        { status: 'completed', conclusion: 'failure' },
      ]),
    ).toBe('failure');
  });
});

describe('deployBlocks', () => {
  const base = { repo: REPO, current: A, head, pending: [head], deploying: false };

  it('CI가 통과하면 배포 버튼을 주고, 커밋 제목은 이스케이프한다', () => {
    const v = deployBlocks({ ...base, ci: 'success' });
    expect(hasButton(v.blocks)).toBe(true);
    expect(JSON.stringify(v.blocks)).toContain('&lt;추가&gt;');
    expect(JSON.stringify(v.blocks)).toContain(B);
  });

  it('CI가 진행 중이거나 실패면 버튼이 없다', () => {
    expect(hasButton(deployBlocks({ ...base, ci: 'pending' }).blocks)).toBe(false);
    expect(hasButton(deployBlocks({ ...base, ci: 'failure' }).blocks)).toBe(false);
    expect(hasButton(deployBlocks({ ...base, ci: 'none' }).blocks)).toBe(false);
  });

  it('이미 최신이거나 배포 중이면 버튼이 없다', () => {
    expect(deployBlocks({ ...base, current: B, ci: 'success' }).text).toContain('이미');
    expect(deployBlocks({ ...base, current: B, ci: 'success' }).text).toContain('먼잘단 봇');
    expect(deployBlocks({ ...base, ci: 'success' }).text).toContain('먼잘단 봇');
    expect(hasButton(deployBlocks({ ...base, ci: 'success', deploying: true }).blocks)).toBe(false);
  });
});

describe('rollbackBlocks', () => {
  it('이전 버전이 있을 때만 되돌리기 버튼을 준다', () => {
    expect(hasButton(rollbackBlocks(REPO, B, undefined, false).blocks)).toBe(false);
    const v = rollbackBlocks(REPO, B, { sha: A, subject: '이전', author: 'x' }, false);
    expect(hasButton(v.blocks)).toBe(true);
    expect(hasButton(rollbackBlocks(REPO, B, { sha: A, subject: '', author: '' }, true).blocks)).toBe(false);
  });
});

describe('배포 상태 파일', () => {
  it('current·previous 링크와 기록, 진행 중 여부를 읽는다', async () => {
    const home = mkdtempSync(path.join(os.tmpdir(), 'mjd-'));
    mkdirSync(path.join(home, 'releases', A), { recursive: true });
    mkdirSync(path.join(home, 'releases', B), { recursive: true });
    symlinkSync(`releases/${B}`, path.join(home, 'current'));
    symlinkSync(`releases/${A}`, path.join(home, 'previous'));
    mkdirSync(path.join(home, '.deploy'));
    writeFileSync(path.join(home, '.deploy', 'history'), `1700000000 ${A} install\n1700000100 ${B} U123\n`);

    let s = await readDeployState(home);
    expect(s).toMatchObject({ current: B, previous: A, deploying: false });
    expect(s.last).toEqual({ at: 1700000100, sha: B, user: 'U123' });

    await writeRequest(home, { action: 'deploy', sha: B, user: 'U123', channel: 'C0123456', thread: '1.2' });
    expect(JSON.parse(readFileSync(path.join(home, '.deploy', 'request.json'), 'utf8')).sha).toBe(B);
    s = await readDeployState(home);
    expect(s.deploying).toBe(true);
  });

  it('REVISION 파일이 있으면 버전으로 읽는다', () => {
    const dir = mkdtempSync(path.join(os.tmpdir(), 'mjd-'));
    expect(readRevision(dir)).toBeUndefined();
    writeFileSync(path.join(dir, 'REVISION'), `${A}\n`);
    expect(readRevision(dir)).toBe(A);
  });
});

describe('설정', () => {
  it('CHANNELS 없이도 시작할 수 있다', () => {
    const c = loadConfig({
      SLACK_BOT_TOKEN: 'xoxb-test',
      SLACK_SIGNING_SECRET: 's',
      RELAY_API_KEYS: 'k'.repeat(64),
    });
    expect(c.channels.size).toBe(0);
  });

  it('배포 기록 채널 기본값은 deploy', () => {
    const c = loadConfig({
      SLACK_BOT_TOKEN: 'xoxb-test',
      SLACK_SIGNING_SECRET: 's',
      RELAY_API_KEYS: 'k'.repeat(64),
    });
    expect(c.deployChannel).toBe('deploy');
  });
});
