import stringWidth from 'string-width';
import { stripVTControlCharacters } from 'node:util';
import { spawn, type ChildProcess } from 'node:child_process';
import { existsSync } from 'node:fs';
import path from 'node:path';
import type { Writable } from 'node:stream';
import { fileURLToPath } from 'node:url';

const interactive = Boolean(
  process.stdout.isTTY
  && !process.env.NO_COLOR
  && process.env.TERM !== 'dumb',
);

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const PROJECT_ROOT = path.resolve(__dirname, '../..');

const ansi = {
  reset: '\x1b[0m',
  bold: '\x1b[1m',
  cyan: '\x1b[38;5;37m',
  green: '\x1b[38;5;35m',
  yellow: '\x1b[38;5;172m',
  red: '\x1b[38;5;167m',
  gray: '\x1b[38;5;245m',
  dark: '\x1b[38;5;238m',
  clear: '\x1b[2J\x1b[H',
  hideCursor: '\x1b[?25l',
  showCursor: '\x1b[?25h',
  altScreen: '\x1b[?1049h',
  mainScreen: '\x1b[?1049l',
  mouseOn: '\x1b[?1000h\x1b[?1006h',
  mouseOff: '\x1b[?1000l\x1b[?1006l\x1b[?1007l',
} as const;

type Tone = 'success' | 'info' | 'warn' | 'error' | 'muted';
type ConsoleMethod = 'log' | 'warn' | 'error';

interface ActivityEvent {
  time: string;
  label: string;
  message: string;
  tone: Tone;
}

interface ServiceState {
  bridge: 'starting' | 'online' | 'stopping' | 'error';
  telegram: 'waiting' | 'online' | 'error';
  zalo: 'waiting' | 'online' | 'error';
  users: number;
  topics: number;
  version: string;
  phase: string;
  events: ActivityEvent[];
}

const state: ServiceState = {
  bridge: 'starting',
  telegram: 'waiting',
  zalo: 'waiting',
  users: 0,
  topics: 0,
  version: '1.0.0',
  phase: 'STARTUP',
  events: [],
};

const nativeConsole: Record<ConsoleMethod, (...args: unknown[]) => void> = {
  log: console.log.bind(console),
  warn: console.warn.bind(console),
  error: console.error.bind(console),
};

const toneStyle: Record<Tone, { symbol: string; color: string }> = {
  success: { symbol: '●', color: ansi.green },
  info: { symbol: '◆', color: ansi.cyan },
  warn: { symbol: '▲', color: ansi.yellow },
  error: { symbol: '×', color: ansi.red },
  muted: { symbol: '·', color: ansi.gray },
};

const tagAliases: Record<string, string> = {
  boot: 'SYSTEM',
  usercache: 'CACHE',
  zalo: 'ZALO',
  zalohandler: 'ZALO RX',
  telegram: 'TELEGRAM',
  telegramhandler: 'TELEGRAM',
  'tg→zalo': 'TG → ZALO',
  'zalo→tg': 'ZALO → TG',
};

let consoleThemeInstalled = false;
let dashboardActive = false;
let renderQueued = false;
let dashboardTimer: ReturnType<typeof setInterval> | null = null;

let inputActive = false;
let scrollOffset = 0;
let lastActivityHeight = 5;
let selectionMode = false;
let charmTuiProcess: ChildProcess | null = null;
let charmTuiStream: Writable | null = null;
let charmTuiActive = false;

function paint(text: string, color: string, bold = false): string {
  if (!interactive) return text;
  return `${bold ? ansi.bold : ''}${color}${text}${ansi.reset}`;
}

function clock(): string {
  return new Intl.DateTimeFormat('en-GB', {
    hour: '2-digit', minute: '2-digit', second: '2-digit', hour12: false,
  }).format(new Date());
}

function uptime(): string {
  const total = Math.floor(process.uptime());
  const hours = Math.floor(total / 3600);
  const minutes = Math.floor((total % 3600) / 60);
  const seconds = total % 60;
  return [hours, minutes, seconds].map(value => String(value).padStart(2, '0')).join(':');
}

function canUseDashboard(): boolean {
  return interactive
    && process.env.ZALO_TG_TUI !== '0';
}

function canUseCharmTui(): boolean {
  return canUseDashboard()
    && process.env.ZALO_TG_TUI_ENGINE !== 'ansi';
}

function tuiMouseCaptureEnabled(): boolean {
  const value = process.env.ZALO_TG_TUI_MOUSE?.trim().toLowerCase();
  return !['0', 'false', 'off', 'no', 'native'].includes(value ?? '');
}

function tuiBinaryName(): string {
  return process.platform === 'win32' ? 'zalo-tg-tui.exe' : 'zalo-tg-tui';
}

function resolveCharmTuiBinary(): string | null {
  const explicit = process.env.ZALO_TG_TUI_BIN?.trim();
  const candidates = [
    explicit || undefined,
    path.resolve(process.cwd(), 'bin', tuiBinaryName()),
    path.resolve(PROJECT_ROOT, 'bin', tuiBinaryName()),
  ].filter((candidate): candidate is string => Boolean(candidate));
  for (const candidate of candidates) {
    if (existsSync(candidate)) return candidate;
  }
  return null;
}

function tuiState(): ServiceState {
  return {
    ...state,
    events: state.events.slice(-200),
  };
}

function sendCharmTui(payload: Record<string, unknown>): boolean {
  if (!charmTuiActive || !charmTuiStream || charmTuiStream.destroyed || !charmTuiStream.writable) {
    return false;
  }
  try {
    charmTuiStream.write(`${JSON.stringify(payload)}\n`);
    return true;
  } catch {
    charmTuiActive = false;
    return false;
  }
}

function stopCharmTui(): void {
  if (!charmTuiActive && !charmTuiProcess) return;
  sendCharmTui({ type: 'quit', state: tuiState() });
  try { charmTuiStream?.end(); } catch { /* ignore */ }
  charmTuiActive = false;
  charmTuiStream = null;
  charmTuiProcess = null;
}

function shouldDumpCharmTuiExit(): boolean {
  if (process.env.ZALO_TG_TUI_DUMP_ON_EXIT === '0') return false;
  if (process.uptime() < 20) return true;
  return state.events.slice(-8).some(event => event.tone === 'error');
}

function dumpCharmTuiExit(reason: string): void {
  if (!shouldDumpCharmTuiExit()) return;
  nativeConsole.warn('');
  nativeConsole.warn(`${paint('▲', ansi.yellow, true)} ${paint('Bridge stopped', ansi.yellow, true)} ${paint(reason, ansi.gray)}`);
  for (const event of state.events.slice(-8)) {
    streamEvent(event, event.tone === 'error' ? 'error' : event.tone === 'warn' ? 'warn' : 'log');
  }
}

function startCharmTui(): boolean {
  if (!canUseCharmTui()) return false;
  const binary = resolveCharmTuiBinary();
  if (!binary) return false;
  try {
    const child = spawn(binary, [], {
      stdio: ['inherit', 'inherit', 'inherit', 'pipe'],
      env: {
        ...process.env,
        ZALO_TG_TUI_SIDECAR: '1',
      },
    });
    const eventStream = child.stdio[3] as Writable | undefined;
    if (!eventStream) {
      child.kill();
      return false;
    }
    eventStream.on('error', () => { charmTuiActive = false; });
    charmTuiProcess = child;
    charmTuiStream = eventStream;
    charmTuiActive = true;
    const fallback = () => {
      if (charmTuiProcess !== child) return;
      charmTuiActive = false;
      charmTuiStream = null;
      charmTuiProcess = null;
      if (state.bridge === 'stopping') return;
      setupInteractiveInput();
      dashboardTimer = setInterval(scheduleRender, 1000);
      renderDashboard();
    };
    child.once('exit', fallback);
    child.once('error', fallback);
    sendCharmTui({ type: 'snapshot', state: tuiState() });
    return true;
  } catch {
    charmTuiActive = false;
    charmTuiStream = null;
    charmTuiProcess = null;
    return false;
  }
}

const segmenter = new Intl.Segmenter(undefined, { granularity: 'grapheme' });

export function fitLine(value: string, width: number): string {
  if (width < 1) return '';
  if (stringWidth(value) <= width) return value;
  let used = 0;
  for (const { index, segment } of segmenter.segment(value)) {
    used += stringWidth(segment);
    if (used >= width) return value.slice(0, index) + '…';
  }
  return value;
}

function wait(ms: number): Promise<void> {
  return new Promise(resolve => setTimeout(resolve, ms));
}

function maxScrollOffset(): number {
  return Math.max(0, state.events.length - lastActivityHeight);
}

function scrollActivity(delta: number): void {
  scrollOffset = Math.max(0, Math.min(maxScrollOffset(), scrollOffset + delta));
  scheduleRender();
}

function setSelectionMode(enabled: boolean): void {
  selectionMode = enabled;
  if (enabled) {
    if (tuiMouseCaptureEnabled()) process.stdout.write(ansi.mouseOff);
    // Render the SELECT indicator once, then freeze the screen so incoming
    // events cannot invalidate Terminal.app's native text selection.
    renderDashboard(true);
  } else {
    if (tuiMouseCaptureEnabled()) process.stdout.write(ansi.mouseOn);
    renderDashboard(true);
  }
}

function handleInput(data: Buffer | string): void {
  const input = data.toString();
  if (input.includes('\x03')) {
    // Raw mode turns Ctrl+C into a byte instead of a terminal signal. Signal
    // the whole foreground process group so npm/tsx/run.sh stop with the bot.
    process.kill(0, 'SIGINT');
    return;
  }
  if (input === 's' || input === 'S') {
    setSelectionMode(!selectionMode);
    return;
  }
  if (selectionMode) return;
  // SGR mouse packets (Terminal.app, iTerm2, Kitty). Count every packet in a
  // chunk so smooth trackpad gestures do not collapse into a single step.
  const wheelUp = input.match(/\x1b\[<64;\d+;\d+[mM]/g)?.length ?? 0;
  const wheelDown = input.match(/\x1b\[<65;\d+;\d+[mM]/g)?.length ?? 0;
  if (wheelUp > 0) scrollActivity(wheelUp);
  if (wheelDown > 0) scrollActivity(-wheelDown);

  // X10/legacy mouse packets: wheel-up is button byte 96 (`), down is 97 (a).
  const legacyUp = input.match(/\x1b\[M`[\s\S]{2}/g)?.length ?? 0;
  const legacyDown = input.match(/\x1b\[Ma[\s\S]{2}/g)?.length ?? 0;
  if (legacyUp > 0) scrollActivity(legacyUp);
  if (legacyDown > 0) scrollActivity(-legacyDown);
  if (input.includes('\x1b[5~')) scrollActivity(lastActivityHeight);
  else if (input.includes('\x1b[6~')) scrollActivity(-lastActivityHeight);
  else {
    // Alternate-scroll may batch many trackpad ticks into one stdin chunk.
    const arrowUp = input.match(/\x1b\[A/g)?.length ?? 0;
    const arrowDown = input.match(/\x1b\[B/g)?.length ?? 0;
    if (arrowUp > 0) scrollActivity(arrowUp);
    else if (arrowDown > 0) scrollActivity(-arrowDown);
    else if (input === 'k' || input === 'K') scrollActivity(1);
    else if (input === 'j' || input === 'J') scrollActivity(-1);
  }
  if (input.includes('\x1b[H') || input === 'g') {
    scrollOffset = maxScrollOffset();
    scheduleRender();
  } else if (input.includes('\x1b[F') || input === 'G') {
    scrollOffset = 0;
    scheduleRender();
  }
}

function setupInteractiveInput(): void {
  if (inputActive || !dashboardActive || !process.stdin.isTTY || typeof process.stdin.setRawMode !== 'function') return;
  inputActive = true;
  process.stdin.setEncoding('utf8');
  process.stdin.setRawMode(true);
  process.stdin.resume();
  process.stdin.on('data', handleInput);
  process.stdout.write(`${ansi.altScreen}${tuiMouseCaptureEnabled() ? ansi.mouseOn : ''}${ansi.hideCursor}`);
}

function cleanupInteractiveInput(): void {
  if (!inputActive) return;
  inputActive = false;
  process.stdin.off('data', handleInput);
  if (process.stdin.isTTY && typeof process.stdin.setRawMode === 'function') process.stdin.setRawMode(false);
  process.stdin.pause();
  process.stdout.write(`${ansi.mouseOff}${ansi.showCursor}${ansi.mainScreen}`);
}

function renderDashboard(force = false): void {
  if (!dashboardActive || charmTuiActive || !canUseDashboard() || (selectionMode && !force)) return;
  const width = (process.stdout.columns || 100) - 4;
  const height = process.stdout.rows || 30;
  if (width < 36 || height < 8) {
    process.stdout.write(ansi.clear + fitLine('zalo-tg   resize to 40 × 8', width));
    return;
  }
  const muted = (s: string) => paint(s, ansi.gray);
  const align = (a: string, b: string) => a + ' '.repeat(Math.max(1, width - a.length - b.length)) + muted(b);
  const service = (name: string, status: string) => name + paint(status,
    status === 'online' ? ansi.green : status === 'error' ? ansi.red : ansi.cyan);
  const summary = width < 56 ? uptime() : `${state.topics} topics   ${state.users} users   ${uptime()}`;
  const rule = paint('─'.repeat(width), ansi.dark);
  lastActivityHeight = height - 6;
  scrollOffset = Math.min(scrollOffset, maxScrollOffset());
  const end = state.events.length - scrollOffset;
  const events = state.events.slice(Math.max(0, end - lastActivityHeight), end);
  const lines = [
    align(`zalo-tg  v${state.version}`, summary),
    [service(width < 50 ? '' : 'Bridge ', state.bridge),
      service(width < 50 ? 'TG ' : 'Telegram ', state.telegram), service('Zalo ', state.zalo)].join('   '),
    rule,
    align('Activity', selectionMode ? 'paused   s resume' : scrollOffset ? `+${scrollOffset}   G live` : 'live'),
  ];
  for (const event of events) {
    const labelWidth = width < 48 ? 7 : 11;
    const label = fitLine(event.label.toLowerCase(), labelWidth);
    const level = event.tone === 'success' ? 'ok' : event.tone === 'muted' ? 'debug' : event.tone;
    const color = toneStyle[event.tone].color;
    const detail = fitLine(event.message, width - 12 - labelWidth - (width >= 62 ? 7 : 0));
    lines.push(muted(event.time) + '  ' + (width >= 62 ? paint(level.padEnd(7), color) : '') +
      paint(label, ansi.cyan) + ' '.repeat(labelWidth - stringWidth(label) + 2) +
      (['warn', 'error'].includes(event.tone) ? paint(detail, color) : detail));
  }
  if (!events.length) lines.push(muted('Waiting for activity…'));
  while (lines.length < height - 2) lines.push('');
  lines.push(rule, muted(width < 60 ? '↑↓ scroll   s select   ^C stop' : '↑↓ scroll    s select    G live    PgUp/PgDn page    ^C stop'));
  process.stdout.write(ansi.hideCursor + '\x1b[H' + lines.map(line => '  ' + line + '\x1b[K').join('\n'));
}

function scheduleRender(): void {
  if (!dashboardActive || charmTuiActive || renderQueued || selectionMode) return;
  renderQueued = true;
  setImmediate(() => {
    renderQueued = false;
    renderDashboard();
  });
}

function updateServiceState(label: string, detail: string, tone: Tone): void {
  const key = label.toLowerCase();
  if (key === 'telegram') state.telegram = tone === 'success' ? 'online' : tone === 'error' ? 'error' : 'waiting';
  if (key === 'zalo') state.zalo = tone === 'success' ? 'online' : tone === 'error' ? 'error' : 'waiting';
  if (key === 'bridge') state.bridge = tone === 'success' ? 'online' : tone === 'error' ? 'error' : 'starting';
  if (key === 'cache') {
    const match = /(\d+) users.*?(\d+) topics/.exec(detail);
    if (match) {
      state.users = Number(match[1]);
      state.topics = Number(match[2]);
    }
  }
}

function streamEvent(event: ActivityEvent, method: ConsoleMethod, rest: unknown[] = []): void {
  const style = toneStyle[event.tone];
  nativeConsole[method](
    `${paint(event.time, ansi.gray)}  ${paint(style.symbol, style.color, true)}  ${paint(event.label.padEnd(11), ansi.cyan, true)} ${event.message}`,
    ...rest,
  );
}

function formatDashboardValue(value: unknown): string {
  if (value instanceof AggregateError) {
    const causes = value.errors
      .slice(0, 3)
      .map(formatDashboardValue)
      .join(' | ');
    return `${value.name}: ${value.message}${causes ? `; ${causes}` : ''}`;
  }
  if (value instanceof Error) {
    const cause = 'cause' in value && value.cause !== undefined
      ? `; cause=${formatDashboardValue(value.cause)}`
      : '';
    return `${value.name}: ${value.message}${cause}`;
  }
  if (value && typeof value === 'object') {
    const record = value as Record<string, unknown>;
    const response = record.response;
    if (response && typeof response === 'object') {
      const apiResponse = response as Record<string, unknown>;
      const code = apiResponse.error_code ?? apiResponse.status;
      const description = apiResponse.description ?? apiResponse.statusText;
      if (code !== undefined || description !== undefined) {
        return [code, description].filter(part => part !== undefined).join(' · ');
      }
    }
    if (typeof record.message === 'string') return record.message;
    try { return JSON.stringify(value); } catch { return String(value); }
  }
  return String(value);
}

function dashboardLogMessage(message: string, rest: unknown[]): string {
  if (!dashboardActive || !canUseDashboard() || rest.length === 0) return message;
  const details = rest.map(formatDashboardValue).join(' · ').replace(/[\r\n]+/g, ' ↵ ');
  return details ? `${message} ${details}` : message;
}

function addEvent(label: string, message: string, tone: Tone, method: ConsoleMethod = 'log', rest: unknown[] = []): void {
  const clean = (value: string) => stripVTControlCharacters(value).replace(/[\x00-\x1f\x7f-\x9f]+/g, ' ')
    .replace(/\b\d{6,}:[A-Za-z0-9_-]{30,}/g, '[redacted]');
  const event: ActivityEvent = {
    time: clock(), label: fitLine(clean(label), 11), message: clean(message).slice(0, 1000), tone,
  };
  if (scrollOffset > 0) scrollOffset++;
  state.events.push(event);
  if (state.events.length > 200) state.events.splice(0, state.events.length - 200);
  if (charmTuiActive && sendCharmTui({ type: 'event', event, state: tuiState() })) return;
  if (dashboardActive && canUseDashboard()) scheduleRender();
  else streamEvent(event, method, rest);
}

function formatTaggedLog(method: ConsoleMethod, args: unknown[]): void {
  const first = args[0];
  if (typeof first !== 'string') {
    if (dashboardActive && canUseDashboard()) {
      addEvent('APP', formatDashboardValue(first), method === 'error' ? 'error' : method === 'warn' ? 'warn' : 'muted');
    } else nativeConsole[method](...args);
    return;
  }
  const match = /^\[([^\]]+)]\s*(.*)$/s.exec(first);
  if (!match) {
    if (dashboardActive && canUseDashboard()) {
      addEvent('APP', first, method === 'error' ? 'error' : method === 'warn' ? 'warn' : 'muted');
    } else nativeConsole[method](...args);
    return;
  }
  const rawTag = match[1] ?? 'LOG';
  const label = tagAliases[rawTag.toLowerCase()] ?? rawTag.toUpperCase();
  const tone: Tone = method === 'error' ? 'error' : method === 'warn' ? 'warn' : 'muted';
  const rest = args.slice(1);
  addEvent(label, dashboardLogMessage(match[2] ?? '', rest), tone, method,
    dashboardActive && canUseDashboard() ? [] : rest);
}

export const terminal = {
  interactive,

  async intro(version: string): Promise<void> {
    state.version = version;
    dashboardActive = canUseDashboard();
    if (dashboardActive && startCharmTui()) {
      return;
    }
    if (dashboardActive) {
      setupInteractiveInput();
      dashboardTimer = setInterval(scheduleRender, 1000);
      renderDashboard();
    }
    else nativeConsole.log(`zalo-tg  v${version}`);
  },

  installConsoleTheme(): void {
    if (consoleThemeInstalled) return;
    consoleThemeInstalled = true;
    console.log = (...args: unknown[]) => formatTaggedLog('log', args);
    console.warn = (...args: unknown[]) => formatTaggedLog('warn', args);
    console.error = (...args: unknown[]) => formatTaggedLog('error', args);
  },

  status(label: string, detail: string, tone: Tone = 'info'): void {
    updateServiceState(label, detail, tone);
    addEvent(label.toUpperCase(), detail, tone);
  },

  section(title: string): void {
    state.phase = title.toUpperCase();
    if (charmTuiActive && sendCharmTui({ type: 'section', state: tuiState() })) return;
    scheduleRender();
  },

  qr(path: string): void {
    addEvent('QR LOGIN', `Scan requested · ${path}`, 'warn');
  },

  async shutdown(reason: string): Promise<void> {
    state.bridge = 'stopping';
    state.phase = 'SHUTDOWN';
    addEvent('LIFECYCLE', reason, 'warn');
    if (charmTuiActive) {
      dashboardActive = false;
      sendCharmTui({ type: 'shutdown', reason, state: tuiState() });
      await wait(1100);
      stopCharmTui();
      await wait(120);
      dumpCharmTuiExit(reason);
      return;
    }
    if (dashboardTimer) clearInterval(dashboardTimer);
    cleanupInteractiveInput();
    dashboardActive = false;
  },
};

if (interactive) {
  process.stdout.on('resize', scheduleRender);
  process.once('exit', () => {
    if (dashboardTimer) clearInterval(dashboardTimer);
    stopCharmTui();
    cleanupInteractiveInput();
    if (!inputActive) process.stdout.write(ansi.showCursor);
  });
}
