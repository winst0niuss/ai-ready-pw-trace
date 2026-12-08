import { createHash } from 'node:crypto';
import { readTrace, zipSource, type NetworkEntry, type StackFrame, type TraceEvent, type TraceSource } from './read-trace.ts';

export const SCHEMA_VERSION = 1;

// Лимиты держат отчёт компактным; при росте трейса растёт только счётчик, а не объём
const LIMITS = {
  lastActions: 15,
  failedRequests: 20,
  console: 20,
  caughtErrors: 10,
  stepContext: 2, // сколько шагов перед упавшим оставить в дереве шагов
  snapshotLines: 200,
  messageChars: 1500,
  textChars: 300,
  urlChars: 200,
  sourceContext: 3,
  // Окно «рядом с ошибкой»: от 10 с до начала упавшего действия до 2 с после его конца
  nearBeforeMs: 10_000,
  nearAfterMs: 2_000,
};

export interface Digest {
  schemaVersion: number;
  source: { file: string; sha256: string };
  test: {
    title: string;
    status: 'failed' | 'passed';
    durationMs: number;
    timeoutMs?: number;
    playwrightVersion?: string;
    browser?: string;
    platform?: string;
  };
  errors: {
    message: string;
    atMs?: number;
    stack: string[];
    sources: { file: string; line: number; excerpt: string }[];
    pageSnapshot?: PageSnapshot; // ARIA-снапшот страницы в момент этой ошибки
  }[];
  lastActions: { atMs: number; durationMs: number; step?: string; title: string; error?: string }[];
  // action — действие с локатором: без него непонятно, что именно не дождалось
  caughtErrors: { firstAtMs: number; count: number; action: string; message: string }[];
  network: {
    // nearError — номер ошибки (с 1), рядом с упавшим действием которой случился запрос
    failed: { atMs: number; method: string; status: number; url: string; count: number; nearError?: number }[];
  };
  console: { atMs: number; level: string; text: string; count: number; nearError?: number }[];
  // только упавшие шаги и несколько перед ними; skippedBefore — сколько шагов пропущено перед этим
  steps: { depth: number; title: string; durationMs: number; failed: boolean; skippedBefore?: number }[];
  // error-context.md из трейса как есть (переводы строк — LF): его дополняет наш отчёт
  errorContext?: string;
  stats: { steps: number; actions: number; requests: number };
}

export interface PageSnapshot {
  text: string;
  totalLines: number;
  truncated: boolean;
}

interface Step {
  id: string;
  parentId?: string;
  method: string;
  title: string;
  start: number;
  end: number;
  error?: string;
}

const LEAF_METHODS = new Set(['pw:api', 'expect']);
const TEST_TIMEOUT = /^Test timeout of \d+ms exceeded/;

// --- мелкие помощники для текста ---

const stripAnsi = (s: string) => s.replace(/\u001b\[[0-9;]*m/g, '');
const firstLine = (s: string) => s.split('\n')[0].trim();
const clip = (s: string, max: number) => (s.length > max ? `${s.slice(0, max)}…` : s);
const cleanMessage = (s: string | undefined) => clip(stripAnsi(s ?? '').trim(), LIMITS.messageChars);
const ms = (value: number) => Math.round(value);

const SENSITIVE_PARAM = /token|secret|pass|pwd|code|key|nonce|session|sig|auth|jwt|ticket/i;

// Маскирует значения чувствительных query-параметров и логин:пароль в URL
export function sanitizeUrl(raw: string): string {
  let url: URL;
  try {
    url = new URL(raw);
  } catch {
    return clip(raw, LIMITS.urlChars);
  }
  url.username = '';
  url.password = '';
  for (const key of [...url.searchParams.keys()]) {
    if (SENSITIVE_PARAM.test(key)) url.searchParams.set(key, '***');
  }
  return clip(url.toString(), LIMITS.urlChars);
}

// Группирует одинаковые записи: время первого появления, число повторов и времена всех повторов
function groupBy<T extends { atMs: number }>(
  items: T[],
  key: (item: T) => string,
): (T & { count: number; times: number[] })[] {
  const groups = new Map<string, T & { count: number; times: number[] }>();
  for (const item of items) {
    const k = key(item);
    const existing = groups.get(k);
    if (existing) {
      existing.count++;
      existing.times.push(item.atMs);
    } else {
      groups.set(k, { ...item, count: 1, times: [item.atMs] });
    }
  }
  return [...groups.values()];
}

// --- пути и исходники ---

const toPosix = (p: string) => p.replace(/\\/g, '/');

const isAbsolute = (p: string) => /^(\/|[A-Za-z]:\/)/.test(p);

// Общий корень проекта — самый длинный общий каталог всех файлов из стеков.
// Псевдо-пути вроде `project#chromium` не учитываем.
function commonRoot(files: string[]): string {
  const absolute = files.map(toPosix).filter(isAbsolute);
  if (!absolute.length) return '';
  const split = absolute.map((f) => f.split('/').slice(0, -1));
  const first = split[0];
  let length = 0;
  while (length < first.length && split.every((parts) => parts[length] === first[length])) length++;
  return length ? `${first.slice(0, length).join('/')}/` : '';
}

function sourceExcerpt(text: string, line: number): string {
  const lines = text.split(/\r?\n/);
  const from = Math.max(1, line - LIMITS.sourceContext);
  const to = Math.min(lines.length, line + LIMITS.sourceContext);
  const width = String(to).length;
  const result: string[] = [];
  for (let n = from; n <= to; n++) {
    const marker = n === line ? '>' : ' ';
    result.push(`${marker} ${String(n).padStart(width)} | ${lines[n - 1]}`.trimEnd());
  }
  return result.join('\n');
}

// --- снимки страницы из error-context ---

// Убирает пустые обёртки `- generic:` и сдвигает их детей на уровень выше
function collapseGenericWrappers(lines: string[]): string[] {
  const result: string[] = [];
  const removedIndents: number[] = [];
  for (const line of lines) {
    const indent = line.length - line.trimStart().length;
    while (removedIndents.length && indent <= (removedIndents.at(-1) as number)) removedIndents.pop();
    if (line.trim() === '- generic:') {
      removedIndents.push(indent);
      continue;
    }
    result.push(' '.repeat(Math.max(0, indent - 2 * removedIndents.length)) + line.trimStart());
  }
  return result;
}

// error-context.md кладёт ARIA-снапшот в секцию `# Page snapshot`,
// а при нескольких ошибках — отдельным yaml-блоком после каждой ошибки
export function extractPageSnapshots(markdown: string): PageSnapshot[] {
  const beforeSource = markdown.split(/^# Test source/m)[0];
  return [...beforeSource.matchAll(/```yaml\r?\n([\s\S]*?)\r?\n```/g)].map((match) => {
    // ref-ы нужны только живому браузеру; в разборе после прогона это шум
    const raw = match[1].replace(/ \[ref=[^\]]+\]/g, '').split(/\r?\n/);
    const lines = collapseGenericWrappers(raw).map((l) => clip(l.trimEnd(), LIMITS.textChars));
    return {
      text: lines.slice(0, LIMITS.snapshotLines).join('\n'),
      totalLines: lines.length,
      truncated: lines.length > LIMITS.snapshotLines,
    };
  });
}

// --- основная функция ---

// Принимает содержимое trace.zip или источник (например, распакованную папку — dirSource)
export function digestTrace(input: Uint8Array | TraceSource, fileName: string): Digest {
  const source = input instanceof Uint8Array ? zipSource(input) : input;
  const raw = readTrace(source);
  const runnerOptions = raw.testEvents.find((e) => e.type === 'context-options');
  const libraryOptions = raw.contextEvents.filter((e) => e.type === 'context-options');
  const testStart = runnerOptions?.monotonicTime ?? 0;
  const rel = (t: number) => ms(t - testStart);

  // Шаги теста: before + after по callId
  const steps = new Map<string, Step>();
  for (const e of raw.testEvents) {
    if (e.type === 'before' && e.callId) {
      steps.set(e.callId, {
        id: e.callId,
        parentId: e.parentId,
        method: e.method ?? '',
        title: e.subtitle ? `${e.title ?? ''} ${e.subtitle}` : (e.title ?? ''),
        start: e.startTime ?? 0,
        end: e.startTime ?? 0,
      });
    }
    if (e.type === 'after' && e.callId) {
      const step = steps.get(e.callId);
      if (!step) continue;
      step.end = e.endTime ?? step.end;
      if (e.error?.message) step.error = cleanMessage(e.error.message);
    }
  }
  const stepList = [...steps.values()].sort((a, b) => a.start - b.start || a.id.localeCompare(b.id));
  const leaves = stepList.filter((s) => LEAF_METHODS.has(s.method));
  const nearestTestStep = (step: Step): string | undefined => {
    for (let p = step.parentId && steps.get(step.parentId); p; p = p.parentId && steps.get(p.parentId)) {
      if (p.method === 'test.step') return p.title;
    }
    return undefined;
  };

  // Финальные ошибки теста
  const finalErrors = raw.testEvents.filter((e) => e.type === 'error');
  const finalMessages = new Set(finalErrors.map((e) => cleanMessage(e.message)));
  const allFrames = [
    ...finalErrors.flatMap((e) => e.stack ?? []),
    ...raw.testEvents.flatMap((e) => (Array.isArray(e.stack) ? e.stack : [])),
  ].filter((f) => !f.file.includes('node_modules'));
  const root = commonRoot([...new Set(allFrames.map((f) => f.file))]);
  const relPath = (file: string) => {
    const posix = toPosix(file);
    return posix.startsWith(root) ? posix.slice(root.length) : posix;
  };

  const errorContext = raw.testEvents
    .flatMap((e) => e.attachments ?? [])
    .filter((a) => a.name === 'error-context' && a.file)
    .map((a) => raw.attachments.get(a.file as string))
    .filter((text): text is string => !!text)
    .at(-1);
  const snapshots = errorContext ? extractPageSnapshots(errorContext) : [];
  // Снапшот на каждую ошибку; если число не совпало — единственный снапшот относится к последней
  const snapshotFor = (index: number) =>
    snapshots.length === finalErrors.length
      ? snapshots[index]
      : index === finalErrors.length - 1
        ? snapshots.at(-1)
        : undefined;

  // Окна вокруг упавших действий: по ним события сети и консоли связываются с ошибками
  const errorWindows: { error: number; from: number; to: number }[] = [];
  const afterHooks = stepList.find((s) => !s.parentId && s.method === 'hook' && s.title === 'After Hooks');
  const errors: Digest['errors'] = finalErrors.map((e, index) => {
    const message = cleanMessage(e.message);
    // Время ошибки — конец самого раннего листового шага с тем же текстом ошибки
    const failedStep =
      leaves.find((s) => s.error === message) ??
      stepList.find((s) => s.error === message) ??
      // Таймаут теста: своего шага нет — момент таймаута = начало After Hooks (раннер сдался и запустил очистку).
      // Прерванное действие завершается позже, и очистка не должна попасть в последние действия.
      (TEST_TIMEOUT.test(message) ? afterHooks : undefined) ??
      // Без After Hooks — прерванное действие, в ошибке которого есть этот текст
      (firstLine(message) ? leaves.find((s) => s.error?.includes(firstLine(message))) : undefined);
    // Для таймаута ошибка — момент, а не интервал: берём начало After Hooks
    const span = failedStep && failedStep === afterHooks ? { start: afterHooks.start, end: afterHooks.start } : failedStep;
    if (span) {
      errorWindows.push({
        error: index + 1,
        from: rel(span.start) - LIMITS.nearBeforeMs,
        to: rel(span.end) + LIMITS.nearAfterMs,
      });
    }
    const frames = (e.stack ?? []).filter((f) => !f.file.includes('node_modules'));
    return {
      message,
      atMs: span ? rel(span.end) : undefined,
      stack: frames.map((f) => `${relPath(f.file)}:${f.line}:${f.column}${f.function ? ` ${f.function}` : ''}`),
      sources: pickSourceFrames(frames).flatMap((f) => {
        const text = raw.sources.get(createHash('sha1').update(f.file).digest('hex'));
        return text ? [{ file: relPath(f.file), line: f.line, excerpt: sourceExcerpt(text, f.line) }] : [];
      }),
      pageSnapshot: snapshotFor(index),
    };
  });

  // Номер первой ошибки, в окно которой попадает хотя бы одно из событий
  const nearErrorOf = (times: number[]) =>
    errorWindows.find((w) => times.some((t) => t >= w.from && t <= w.to))?.error;

  const lastStepEnd = Math.max(testStart, ...stepList.map((s) => s.end));
  const failureAtMs = errors.find((e) => e.atMs !== undefined)?.atMs ?? rel(lastStepEnd);

  const lastActions = leaves
    .filter((s) => rel(s.start) <= failureAtMs)
    .slice(-LIMITS.lastActions)
    .map((s) => ({
      atMs: rel(s.start),
      durationMs: ms(s.end - s.start),
      step: nearestTestStep(s),
      title: clip(s.title, LIMITS.textChars),
      error: s.error ? firstLine(s.error) : undefined,
    }));

  const caughtErrors = groupBy(
    leaves
      .filter((s) => s.error && !finalMessages.has(s.error))
      .map((s) => ({ atMs: rel(s.end), action: clip(s.title, LIMITS.textChars), message: firstLine(s.error as string) })),
    (e) => `${e.action}\n${e.message}`,
  )
    .sort((a, b) => a.atMs - b.atMs || a.action.localeCompare(b.action))
    .slice(0, LIMITS.caughtErrors)
    .map(({ atMs, count, action, message }) => ({ firstAtMs: atMs, count, action, message }));

  const requests = raw.network
    .map((n: NetworkEntry) => ({
      atMs: rel(n._monotonicTime),
      method: n.request.method,
      status: n.response.status,
      url: sanitizeUrl(n.request.url),
      durationMs: ms(n.time),
    }))
    .sort((a, b) => a.atMs - b.atMs || a.url.localeCompare(b.url));

  // Запросы без ответа (status -1) обычно оборваны навигацией — оставляем только рядом с ошибкой
  const failedRequests = groupBy(
    requests.filter((r) => r.status >= 400 || (r.status <= 0 && nearErrorOf([r.atMs]) !== undefined)),
    (r) => `${r.method} ${r.status} ${r.url}`,
  )
    .slice(0, LIMITS.failedRequests)
    .map(({ atMs, method, status, url, count, times }) => ({
      atMs,
      method,
      status,
      url,
      count,
      nearError: nearErrorOf(times),
    }));

  const consoleEntries = raw.contextEvents
    .flatMap((e: TraceEvent) => {
      if (e.type === 'console' && (e.messageType === 'error' || e.messageType === 'warning')) {
        return [{ atMs: rel(e.time ?? 0), level: e.messageType, text: clip(stripAnsi(e.text ?? ''), LIMITS.textChars) }];
      }
      if (e.type === 'event' && e.method === 'pageError') {
        const text = e.params?.error?.error?.message ?? '';
        return [{ atMs: rel(e.time ?? 0), level: 'pageerror', text: clip(stripAnsi(text), LIMITS.textChars) }];
      }
      return [];
    })
    .sort((a, b) => a.atMs - b.atMs || a.text.localeCompare(b.text));
  const consoleGroups = groupBy(consoleEntries, (c) => `${c.level} ${c.text}`)
    .slice(0, LIMITS.console)
    .map(({ atMs, level, text, count, times }) => ({ atMs, level, text, count, nearError: nearErrorOf(times) }));

  // Структура теста: test.step любой глубины и хуки верхнего уровня
  const depthOf = (step: Step) => {
    let depth = 0;
    for (let p = step.parentId && steps.get(step.parentId); p; p = p.parentId && steps.get(p.parentId)) {
      if (p.method === 'test.step') depth++;
    }
    return depth;
  };
  const allSteps = stepList.filter((s) => s.method === 'test.step' || (s.method === 'hook' && !s.parentId));
  // Оставляем упавшие шаги и по stepContext шагов перед каждым: остальное агенту не нужно
  const kept = new Set<number>();
  allSteps.forEach((s, i) => {
    if (s.error) for (let j = Math.max(0, i - LIMITS.stepContext); j <= i; j++) kept.add(j);
  });
  const outline: Digest['steps'] = [];
  let skipped = 0;
  allSteps.forEach((s, i) => {
    if (!kept.has(i)) {
      skipped++;
      return;
    }
    outline.push({
      depth: depthOf(s),
      title: clip(s.title, LIMITS.textChars),
      durationMs: ms(s.end - s.start),
      failed: !!s.error,
      skippedBefore: skipped || undefined,
    });
    skipped = 0;
  });

  return {
    schemaVersion: SCHEMA_VERSION,
    source: { file: fileName, sha256: source.sha256() },
    test: {
      title: toPosix(libraryOptions.find((o) => o.title)?.title ?? fileName),
      status: errors.length ? 'failed' : 'passed',
      durationMs: rel(lastStepEnd),
      timeoutMs: runnerOptions?.testTimeout,
      playwrightVersion: runnerOptions?.playwrightVersion ?? libraryOptions[0]?.playwrightVersion,
      browser: libraryOptions.find((o) => o.browserName)?.browserName,
      platform: libraryOptions[0]?.platform,
    },
    errors,
    lastActions,
    caughtErrors,
    network: { failed: failedRequests },
    console: consoleGroups,
    steps: outline,
    errorContext: errorContext?.replace(/\r\n/g, '\n'),
    stats: { steps: stepList.length, actions: leaves.length, requests: requests.length },
  };
}

// Верхний кадр стека (где упало) и первый кадр из файла теста (какой шаг теста)
function pickSourceFrames(frames: StackFrame[]): StackFrame[] {
  const top = frames[0];
  const spec = frames.find((f) => /\.(spec|test)\.[cm]?[jt]sx?$/.test(f.file));
  return [top, spec].filter((f, i, all): f is StackFrame => !!f && all.findIndex((x) => x === f) === i);
}

// JSON отчёта для файла: снимок страницы убираем — он уже есть в errorContext целиком
export function digestToJson(d: Digest): string {
  const errors = d.errorContext ? d.errors.map(({ pageSnapshot: _, ...rest }) => rest) : d.errors;
  return `${JSON.stringify({ ...d, errors }, null, 2)}\n`;
}
