import { activeGroups } from './zalo/routing.js';
import { getZaloApi, resetZaloApi } from './zalo/client.js';
import { CloseReason, ThreadType } from 'zca-js';
import { setupZaloHandler } from './zalo/handler.js';
import { tgBot, syncTelegramCommands } from './telegram/bot.js';
import { setupTelegramHandler } from './telegram/handler.js';
import { config } from './config.js';
import { startUpdateChecker } from './updater.js';
import { store, userCache } from './store.js';
import { registerShutdownHandler, requestShutdown } from './lifecycle.js';
import { terminal } from './utils/terminal.js';

// ── Global safety net — prevent unhandled rejections from crashing ────────────
process.on('unhandledRejection', (reason) => {
  console.error('[Boot] Unhandled rejection (ignored):', reason);
});
process.on('uncaughtException', (err) => {
  console.error('[Boot] Uncaught exception:', err);
  void requestShutdown('Uncaught exception', 43);
});

// ── Module-level ref to Telegram handler's API setter (used by reconnect) ──────
let _setZaloApi: ((api: Awaited<ReturnType<typeof getZaloApi>> | null) => void) | null = null;
let _reconnectInProgress = false;
let _reconnectTimer: ReturnType<typeof setTimeout> | null = null;
let _activeZaloApi: Awaited<ReturnType<typeof getZaloApi>> | null = null;
let stopping = false;

// ── Boot Zalo (also used when /login swaps in a fresh API) ───────────────────

async function pruneLeftGroupTopics(api: Awaited<ReturnType<typeof getZaloApi>>): Promise<void> {
  try {
    const groups = await api.getAllGroups() as { gridVerMap?: Record<string, string> } | undefined;
    const activeGroupIds = activeGroups(groups);
    if (!activeGroupIds || api !== _activeZaloApi || stopping) return;
    const removed: string[] = [];
    for (const entry of store.all()) {
      if (entry.type === 1 && !activeGroupIds.has(entry.zaloId)) {
        store.remove(entry.topicId);
        removed.push(`${entry.name} (${entry.zaloId})`);
      }
    }
    if (removed.length > 0) {
      terminal.status('topics', `pruned ${removed.length} stale mapping(s)`, 'warn');
    }
  } catch (err) {
    console.warn('[Boot] Could not prune stale group topics:', err);
  }
}

async function startZalo(
  api: Awaited<ReturnType<typeof getZaloApi>>,
  isReconnect = false,
): Promise<void> {
  if (stopping || _activeZaloApi === api) return;
  if (_reconnectTimer) clearTimeout(_reconnectTimer);
  _reconnectTimer = null;
  const previous = _activeZaloApi;
  _activeZaloApi = api;
  try { previous?.listener.stop(); } catch { /* already disconnected */ }
  if (!isReconnect) void pruneLeftGroupTopics(api);
  await setupZaloHandler(api);
  if (stopping || api !== _activeZaloApi) return;
  api.listener.on('error', err => console.warn('[Zalo] Listener error:', err));
  api.listener.once('connected', () => {
    if (stopping || api !== _activeZaloApi) return;
    terminal.status('zalo', 'listener connected', 'success');
    terminal.status('bridge', 'forwarding active', 'success');
    terminal.section('LIVE ACTIVITY');
    if (isReconnect) {
      if (previous) void tgBot.telegram.sendMessage(config.telegram.groupId, '✅ Zalo đã kết nối lại.').catch(() => undefined);
      try {
        // Recover recent gap after disconnect (messages + reactions in both DM/group).
        api.listener.requestOldMessages(ThreadType.User);
        api.listener.requestOldMessages(ThreadType.Group);
        api.listener.requestOldReactions(ThreadType.User);
        api.listener.requestOldReactions(ThreadType.Group);
        terminal.status('sync', 'catch-up requested after reconnect', 'info');
      } catch (err) {
        console.warn('[Boot] Failed to request catch-up sync:', err);
      }
    }
  });
  const scheduleReconnect = (delayMs: number): void => {
    if (_reconnectTimer || _reconnectInProgress) return;
    _reconnectTimer = setTimeout(() => {
      _reconnectTimer = null;
      void (async () => {
        if (stopping || api !== _activeZaloApi || _reconnectInProgress) return;
        _reconnectInProgress = true;
        try {
          resetZaloApi();
          const newApi = await getZaloApi();
          if (stopping || api !== _activeZaloApi) return;
          _setZaloApi?.(newApi);
          await startZalo(newApi, true);
        } catch (err) {
          console.error('[Boot] Zalo reconnect failed:', err);
          tgBot.telegram.sendMessage(
            config.telegram.groupId,
            '⚠️ Kết nối lại Zalo thất bại. Hãy dùng <b>/login</b> để đăng nhập lại.',
            { parse_mode: 'HTML' },
          ).catch(() => undefined);
        } finally {
          _reconnectInProgress = false;
        }
      })();
    }, delayMs);
  };

  // Auto-reconnect only on closings that are safe to recover automatically.
  api.listener.once('disconnected', (code: CloseReason, reason: string) => {
    if (stopping || api !== _activeZaloApi || code === CloseReason.ManualClosure) return;
    _setZaloApi?.(null);
    terminal.status('zalo', 'disconnected', 'error');
    terminal.status('bridge', 'forwarding paused', 'error');
    if (code === CloseReason.DuplicateConnection) {
      console.warn(`[Boot] Zalo disconnected: duplicate connection (code=${code}, reason=${reason})`);
      tgBot.telegram.sendMessage(
        config.telegram.groupId,
        '⚠️ Zalo bị ngắt do đăng nhập trùng phiên (duplicate connection). Đóng phiên Zalo Web/PC khác rồi dùng <b>/login</b> nếu cần.',
        { parse_mode: 'HTML' },
      ).catch(() => undefined);
      return;
    }
    if (code === CloseReason.KickConnection) {
      console.warn(`[Boot] Zalo disconnected: kicked connection (code=${code}, reason=${reason})`);
      tgBot.telegram.sendMessage(
        config.telegram.groupId,
        '⚠️ Zalo đã ngắt phiên bridge (kick connection). Vui lòng đăng nhập lại bằng <b>/login</b>.',
        { parse_mode: 'HTML' },
      ).catch(() => undefined);
      return;
    }
    console.warn(`[Boot] Zalo disconnected (code=${code}, reason=${reason}), reconnecting in 5 s…`);
    tgBot.telegram.sendMessage(
      config.telegram.groupId,
      '⚠️ Zalo bị ngắt kết nối, đang thử kết nối lại…',
    ).catch(() => undefined);
    scheduleReconnect(5_000);
  });
  api.listener.start();
}

async function main(): Promise<void> {
  await terminal.intro('1.0.0');
  terminal.installConsoleTheme();
  terminal.section('STARTUP');
  terminal.status('runtime', `${process.version} · pid ${process.pid}`, 'muted');
  terminal.status('cache', `${userCache.stats().users} users · ${store.all().length} topics restored`, 'muted');

  // ── Auto update checker — must register BEFORE setupTelegramHandler ─────────
  // bot.action() is middleware; the catch-all on('callback_query') in handler.ts
  // doesn't call next(), so ua: callbacks must be registered first in the chain.
  startUpdateChecker(tgBot);

  // ── Wire up Telegram handler BEFORE launching the bot ─────────────────────
  // setupTelegramHandler returns a setter to inject the Zalo API after auto-login.
  const setZaloApi = setupTelegramHandler(null, async (newApi) => {
    await startZalo(newApi, true);
  });
  _setZaloApi = setZaloApi;

  // ── Graceful shutdown/restart shared by signals, commands and polling ──────
  registerShutdownHandler(async (reason, exitCode) => {
    stopping = true;
    const outro = terminal.shutdown(`${reason} · exit ${exitCode}`);
    if (_reconnectTimer) {
      clearTimeout(_reconnectTimer);
      _reconnectTimer = null;
    }
    try { _activeZaloApi?.listener.stop(); } catch { /* ignore */ }
    try { await tgBot.stop(reason); } catch { /* bot may not have launched yet */ }
    // Let debounced msg/user-cache persistence finish before process exit.
    await new Promise(r => setTimeout(r, 2500));
    await outro;
    process.exit(exitCode);
  });

  // ── Start Telegram bot so /login can be received immediately ───────────────
  // NOTE: tgBot.launch() runs the polling loop forever, so we must NOT await it.
  // The second argument callback fires once getMe() + deleteWebhook() succeed.
  void tgBot.launch({ allowedUpdates: ['message', 'callback_query', 'message_reaction', 'poll_answer', 'poll'] }, () => {
    terminal.status('telegram', 'bot authenticated', 'success');
    void tgBot.telegram.getChat(config.telegram.groupId).then(chat => {
      if (chat.type !== 'supergroup' || !chat.is_forum) {
        terminal.status('telegram', 'enable Topics in the bridge supergroup', 'error');
      }
    }).catch(() => terminal.status('telegram', 'cannot access group · check TG_GROUP_ID and membership', 'error'));

    syncTelegramCommands()
      .then(() => terminal.status('commands', 'menu synchronized', 'success'))
      .catch((err: unknown) => console.warn('[Boot] Failed to sync Telegram commands:', err));

    // ── Attempt Zalo login in background ────────────────────────────────────
    // If credentials.json exists → connects automatically and updates currentApi.
    // If not → notifies the user to run /login.
    getZaloApi()
      .then(async (api) => {
        if (stopping || _activeZaloApi) return;
        setZaloApi(api);   // ← inject into Telegram handler so TG→Zalo works
        await startZalo(api);
      })
      .catch((err: unknown) => {
        console.warn('[Boot] Zalo auto-login failed:', err);
        tgBot.telegram
          .sendMessage(
            config.telegram.groupId,
            '⚠️ Chưa đăng nhập Zalo. Gửi <b>/login</b> để đăng nhập.',
            { parse_mode: 'HTML' },
          )
          .catch(() => undefined);
      });
  }).catch((err: unknown) => {
    console.error('[Boot] Telegram polling stopped:', err);
    // Do not leave a half-alive Zalo-only bridge. A supervisor/run.sh can
    // restart exit code 43; a direct npm start exits visibly instead of lying.
    void requestShutdown('Telegram polling failure', 43);
  });

  terminal.status('bridge', 'starting services…', 'info');

  process.once('SIGINT',  () => { void requestShutdown('Received SIGINT', 0); });
  process.once('SIGTERM', () => { void requestShutdown('Received SIGTERM', 0); });
}

main().catch((err: unknown) => {
  console.error('[Boot] Fatal error:', err);
  process.exit(1);
});
