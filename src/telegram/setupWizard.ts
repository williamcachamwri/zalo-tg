import { randomUUID } from 'node:crypto';
import { escapeHtml } from '../utils/format.js';
/**
 * Interactive /setup wizard — configure bridge env vars straight from Telegram.
 *
 * Bool flags are answered with inline buttons; free-form values (URLs, thread
 * lists) are typed as a normal message in the bridge group. Changes are written
 * back to .env and take effect after /restart.
 */

import { readFileSync, existsSync } from 'fs';
import path from 'path';
import { writePrivateTextFileSync } from '../utils/privateFile.js';
import { PROJECT_ROOT } from '../utils/paths.js';

export interface SetupStep {
  key: string;
  title: string;
  description: string;
  kind: 'bool' | 'text';
  current: (env: NodeJS.ProcessEnv) => string;
  condition?: (answers: Record<string, string>, env: NodeJS.ProcessEnv) => boolean;
}

export interface SetupSession {
  userId: number;
  nonce: string;
  threadId?: number;
  steps: SetupStep[];
  idx: number;
  answers: Record<string, string>;
  awaitingText: boolean;
  expiresAt: number;
}

const SESSION_TTL_MS = 10 * 60_000;
const _sessions = new Map<number, SetupSession>();

function currentBool(key: string, fallback: string): (env: NodeJS.ProcessEnv) => string {
  return (env) => env[key]?.trim() || fallback;
}

export const SETUP_STEPS: SetupStep[] = [
  {
    key: 'LOCAL_BOT_API',
    title: 'LOCAL_BOT_API',
    description: 'Dùng Telegram Local Bot API để gửi file lớn (tối đa 2 GB thay vì 20 MB)?',
    kind: 'bool',
    current: currentBool('LOCAL_BOT_API', '0'),
  },
  {
    key: 'TG_LOCAL_SERVER',
    title: 'TG_LOCAL_SERVER',
    description: 'URL của server Local Bot API (ví dụ http://127.0.0.1:8081 hoặc https://...).',
    kind: 'text',
    current: (env) => env.TG_LOCAL_SERVER?.trim() || '(trống)',
    condition: (answers, env) =>
      ((answers.LOCAL_BOT_API ?? env.LOCAL_BOT_API?.trim()) || '0') === '1',
  },
  {
    key: 'ZALO_SKIP_MUTED_GROUPS',
    title: 'ZALO_SKIP_MUTED_GROUPS',
    description: 'Bỏ qua hoàn toàn các nhóm Zalo đang mute (không mirror lên Telegram)?',
    kind: 'bool',
    current: currentBool('ZALO_SKIP_MUTED_GROUPS', '0'),
  },
  {
    key: 'ZALO_MUTE_SILENT',
    title: 'ZALO_MUTE_SILENT',
    description: 'Mirror thread Zalo đang mute thành tin Telegram silent (không ping)?',
    kind: 'bool',
    current: currentBool('ZALO_MUTE_SILENT', '1'),
  },
  {
    key: 'ZALO_DM_NATIVE_REACTION',
    title: 'ZALO_DM_NATIVE_REACTION',
    description: 'Hiển thị cảm xúc Zalo ở DM dạng native reaction trên tin nhắn?\nChọn Không nếu muốn dùng reply tổng hợp kèm số lượng (❤️ ×3 Tên).',
    kind: 'bool',
    current: currentBool('ZALO_DM_NATIVE_REACTION', '1'),
  },
  {
    key: 'ZALO_EXCLUDE_THREADS',
    title: 'ZALO_EXCLUDE_THREADS',
    description: 'Các thread Zalo KHÔNG mirror (ngăn cách bằng dấu phẩy): "type:id", type 0=DM, 1=nhóm.\nVí dụ: 0:123456789,1:987654321 — để trống nếu không cần.',
    kind: 'text',
    current: (env) => env.ZALO_EXCLUDE_THREADS?.trim() || '(trống)',
  },
];

function getSession(userId: number): SetupSession | undefined {
  const session = _sessions.get(userId);
  if (session && session.expiresAt < Date.now()) {
    _sessions.delete(userId);
    return undefined;
  }
  return session;
}

function formatEnvLine(key: string, value: string): string {
  const needsQuote = /[\s#"']/.test(value);
  return `${key}=${needsQuote ? JSON.stringify(value) : value}`;
}

/** Upsert keys into .env preserving comments, order and unrelated lines. */
export function writeEnvUpdates(updates: Record<string, string>, envPath?: string): string[] {
  const resolved = envPath ?? path.join(PROJECT_ROOT, '.env');
  const lines = existsSync(resolved) ? readFileSync(resolved, 'utf8').split('\n') : [];
  const pending = new Map(Object.entries(updates));
  const out: string[] = [];
  for (const line of lines) {
    const m = line.match(/^\s*([A-Za-z_][A-Za-z0-9_]*)\s*=/);
    if (m && Object.hasOwn(updates, m[1]!)) {
      if (!pending.has(m[1]!)) continue;
      out.push(formatEnvLine(m[1]!, pending.get(m[1]!)!));
      pending.delete(m[1]!);
    } else {
      out.push(line);
    }
  }
  for (const [key, value] of pending) out.push(formatEnvLine(key, value));
  writePrivateTextFileSync(resolved, out.join('\n').replace(/\n+$/, '') + '\n');
  return Object.keys(updates);
}

function stepText(session: SetupSession, step: SetupStep): string {
  const total = session.steps.length;
  const value = session.answers[step.key];
  const suffix = value !== undefined ? `\nGiá trị mới: <b>${escapeHtml(value)}</b>` : '';
  return [
    `⚙️ <b>Cấu hình bridge</b> — bước ${Math.min(session.idx + 1, total)}/${total}`,
    '',
    `<b>${step.title}</b> — ${step.description}`,
    `Giá trị hiện tại: <code>${escapeHtml(step.current(process.env))}</code>${suffix}`,
  ].join('\n');
}

function boolKeyboard(session: SetupSession) {
  const key = `setup:${session.nonce}:${session.idx}`;
  const extra: Array<{ text: string; callback_data: string }> = [
    { text: '⏭ Bỏ qua', callback_data: `${key}:skip` },
    { text: '❌ Huỷ', callback_data: `${key}:cancel` },
  ];
  if (session.awaitingText) {
    return { inline_keyboard: [extra] };
  }
  return {
    inline_keyboard: [[
      { text: '✅ Có', callback_data: `${key}:bool:1` },
      { text: '❌ Không', callback_data: `${key}:bool:0` },
      ...extra,
    ]],
  };
}

async function renderStep(
  session: SetupSession,
  send: (text: string, opts: object) => Promise<unknown>,
): Promise<void> {
  const step = session.steps[session.idx]!;
  if (step.kind === 'bool') {
    await send(stepText(session, step), {
      parse_mode: 'HTML',
      reply_markup: boolKeyboard(session),
    });
    return;
  }
  await send(
    stepText(session, step) + '\n\n✍️ Gửi giá trị vào khung chat bên dưới (tin nhắn này sẽ không được chuyển sang Zalo).',
    {
      parse_mode: 'HTML',
      reply_markup: boolKeyboard(session),
    },
  );
}

function advance(
  session: SetupSession,
  send: (text: string, opts: object) => Promise<unknown>,
): Promise<void> {
  session.idx++;
  while (session.idx < session.steps.length) {
    const step = session.steps[session.idx]!;
    if (!step.condition || step.condition(session.answers, process.env)) break;
    session.idx++;
  }
  if (session.idx >= session.steps.length) {
    _sessions.delete(session.userId);
    return finish(session, send);
  }
  session.awaitingText = session.steps[session.idx]!.kind === 'text';
  return renderStep(session, send);
}

async function finish(
  session: SetupSession,
  send: (text: string, opts: object) => Promise<unknown>,
): Promise<void> {
  const updated = writeEnvUpdates(session.answers);
  const summary = updated.length > 0
    ? 'Các biến đã cập nhật:\n' + updated.map(k => `• <code>${k} = ${escapeHtml(session.answers[k]!)}</code>`).join('\n')
    : 'Không có biến nào thay đổi.';
  await send(
    `✅ <b>Đã lưu cấu hình mới!</b>\n\n${summary}\n\n⚠️ Cần khởi động lại để áp dụng — gửi <b>/restart</b>.\nDùng Docker? Nhớ cập nhật thêm biến tương ứng trong docker-compose nếu cần.`,
    { parse_mode: 'HTML' },
  );
}

export function startSetupWizard(
  userId: number,
  threadId: number | undefined,
  send: (text: string, opts: object) => Promise<unknown>,
): SetupSession {
  const session: SetupSession = {
    userId,
    nonce: randomUUID().slice(0, 12),
    threadId,
    steps: SETUP_STEPS,
    idx: 0,
    answers: {},
    awaitingText: SETUP_STEPS[0]!.kind === 'text',
    expiresAt: Date.now() + SESSION_TTL_MS,
  };
  _sessions.set(userId, session);
  void renderStep(session, send);
  return session;
}

export async function handleSetupCallback(
  ctx: {
    from: { id: number };
    answerCbQuery: (text?: string, opts?: object) => Promise<unknown>;
  },
  data: string,
  adminCheck: (userId: number) => Promise<boolean>,
  send: (text: string, opts?: object) => Promise<unknown>,
): Promise<boolean> {
  const session = getSession(ctx.from.id);
  const prefix = `setup:${session?.nonce}:${session?.idx}:`;
  if (!session || !data.startsWith(prefix)) {
    await ctx.answerCbQuery('Bước này đã hết hạn.');
    return false;
  }
  const action = data.slice(prefix.length);
  if (action === 'cancel') {
    _sessions.delete(session.userId);
    await ctx.answerCbQuery('Đã huỷ.');
    await send('❌ Đã huỷ cấu hình.');
    return true;
  }
  if (!await adminCheck(ctx.from.id)) {
    await ctx.answerCbQuery('⛔ Chỉ admin mới có thể cấu hình.', { show_alert: true });
    return true;
  }
  const choice = action.match(/^bool:([01])$/);
  if (getSession(ctx.from.id) !== session || prefix !== `setup:${session.nonce}:${session.idx}:` ||
      (action !== 'skip' && (!choice || session.awaitingText))) {
    await ctx.answerCbQuery('Bước này đã hết hạn.');
    return true;
  }
  if (choice) session.answers[session.steps[session.idx]!.key] = choice[1]!;
  await Promise.all([ctx.answerCbQuery().catch(() => undefined), advance(session, send)]);
  return true;
}

export async function consumeSetupTextAndAdvance(
  userId: number, threadId: number | undefined, text: string,
  adminCheck: (userId: number) => Promise<boolean>,
  send: (text: string, opts?: object) => Promise<unknown>,
): Promise<boolean> {
  const session = getSession(userId);
  if (!session?.awaitingText || (session.threadId ?? 1) !== (threadId ?? 1)) return false;
  const idx = session.idx;
  if (!await adminCheck(userId)) {
    await send('⛔ Không thể xác nhận quyền admin.');
    return true;
  }
  if (getSession(userId) !== session || session.idx !== idx) return true;
  const key = session.steps[idx]!.key;
  const value = text.trim();
  if (key === 'TG_LOCAL_SERVER') {
    try {
      const url = new URL(value);
      if (!['http:', 'https:'].includes(url.protocol) || url.username || url.password || url.search || url.hash) throw Error();
    } catch {
      await send('URL không hợp lệ. Nhập lại URL HTTP(S) của Local Bot API.');
      return true;
    }
  }
  session.answers[key] = value;
  session.awaitingText = false;
  await advance(session, send);
  return true;
}

export function hasActiveSetup(userId: number): boolean {
  return getSession(userId) !== undefined;
}
