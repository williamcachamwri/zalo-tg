import test from 'node:test';
import assert from 'node:assert/strict';
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from 'fs';
import { tmpdir } from 'os';
import path from 'path';
import { writeEnvUpdates, SETUP_STEPS } from '../src/telegram/setupWizard.js';

function tempEnv(initial: string): string {
  const dir = mkdtempSync(path.join(tmpdir(), 'setupwiz-'));
  const envPath = path.join(dir, '.env');
  if (initial !== '') writeFileSync(envPath, initial, 'utf8');
  return envPath;
}

function cleanup(envPath: string): void {
  rmSync(path.dirname(envPath), { recursive: true, force: true });
}

test('writeEnvUpdates creates .env with quoted values when needed', () => {
  const envPath = tempEnv('');
  try {
    const updated = writeEnvUpdates(
      { ZALO_MUTE_SILENT: '0', TG_LOCAL_SERVER: 'http://127.0.0.1:8081', DATA_DIR: 'my dir' },
      envPath,
    );
    assert.deepEqual(updated, ['ZALO_MUTE_SILENT', 'TG_LOCAL_SERVER', 'DATA_DIR']);
    assert.equal(
      readFileSync(envPath, 'utf8'),
      'ZALO_MUTE_SILENT=0\nTG_LOCAL_SERVER=http://127.0.0.1:8081\nDATA_DIR="my dir"\n',
    );
  } finally {
    cleanup(envPath);
  }
});

test('writeEnvUpdates preserves comments, order and unrelated lines', () => {
  const envPath = tempEnv(
    [
      '# Bridge config',
      'TG_TOKEN=123',
      '',
      'ZALO_MUTE_SILENT=1',
      'ZALO_EXCLUDE_THREADS=1:5',
    ].join('\n'),
  );
  try {
    writeEnvUpdates({ ZALO_MUTE_SILENT: '0', NEW_FLAG: '1' }, envPath);
    assert.equal(
      readFileSync(envPath, 'utf8'),
      [
        '# Bridge config',
        'TG_TOKEN=123',
        '',
        'ZALO_MUTE_SILENT=0',
        'ZALO_EXCLUDE_THREADS=1:5',
        'NEW_FLAG=1',
      ].join('\n') + '\n',
    );
  } finally {
    cleanup(envPath);
  }
});

test('writeEnvUpdates replaces an existing value with the same key', () => {
  const envPath = tempEnv('LOCAL_BOT_API=0\n');
  try {
    writeEnvUpdates({ LOCAL_BOT_API: '1' }, envPath);
    assert.equal(readFileSync(envPath, 'utf8'), 'LOCAL_BOT_API=1\n');
  } finally {
    cleanup(envPath);
  }
});

test('TG_LOCAL_SERVER step is only included when LOCAL_BOT_API is enabled', () => {
  const localServerStep = SETUP_STEPS.find(step => step.key === 'TG_LOCAL_SERVER');
  assert.ok(localServerStep, 'TG_LOCAL_SERVER step should exist');
  const condition = localServerStep!.condition!;
  assert.equal(condition({ LOCAL_BOT_API: '1' }, {}), true);
  assert.equal(condition({ LOCAL_BOT_API: '0' }, {}), false);
  assert.equal(condition({}, { LOCAL_BOT_API: '1' }), true);
  assert.equal(condition({}, {}), false);
});

test('wizard steps cover the interactive env variables', () => {
  const keys = SETUP_STEPS.map(step => step.key);
  assert.deepEqual(keys, [
    'LOCAL_BOT_API',
    'TG_LOCAL_SERVER',
    'ZALO_SKIP_MUTED_GROUPS',
    'ZALO_MUTE_SILENT',
    'ZALO_DM_NATIVE_REACTION',
    'ZALO_EXCLUDE_THREADS',
  ]);
});

test('wizard removes stale duplicate overrides', () => {
  const file = tempEnv('FLAG=0\nFLAG=0\n');
  try {
    writeEnvUpdates({ FLAG: '1' },file);
    assert.equal(readFileSync(file,'utf8'),'FLAG=1\n');
  } finally { cleanup(file); }
});

test('General setup rejects stale buttons, other topics, invalid URLs and lost admin rights', async () => {
  const { startSetupWizard, consumeSetupTextAndAdvance, handleSetupCallback } = await import('../src/telegram/setupWizard.js');
  const ctx = { from: { id: 123 }, answerCbQuery: async () => {} };
  const send = async () => {};
  const admin = async () => true;
  const session = startSetupWizard(123, undefined, send);
  const first = `setup:${session.nonce}:0:bool:1`;
  await handleSetupCallback(ctx, first, admin, send);
  assert.equal(session.idx, 1);
  assert.equal(await handleSetupCallback(ctx, first, admin, send), false);
  const url = 'http://127.0.0.1:8081';
  assert.equal(await consumeSetupTextAndAdvance(123, 55, url, admin, send), false);
  assert.equal(await consumeSetupTextAndAdvance(123, undefined, url, async () => false, send), true);
  assert.equal(await consumeSetupTextAndAdvance(123, undefined, 'bad', admin, send), true);
  assert.equal(session.idx, 1);
  assert.equal(await consumeSetupTextAndAdvance(123, undefined, url, admin, send), true);
  assert.equal(session.answers.TG_LOCAL_SERVER, url);
  await handleSetupCallback(ctx, `setup:${session.nonce}:${session.idx}:cancel`, admin, send);
});
