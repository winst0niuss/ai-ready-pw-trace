import { createHash } from 'node:crypto';
import { readdirSync, readFileSync, statSync } from 'node:fs';
import path from 'node:path';
import { unzipSync } from 'fflate';

// Поля событий trace v9 (Playwright 1.63), которые мы используем. Формат внутренний и не документирован.
export interface StackFrame {
  file: string;
  line: number;
  column: number;
  function?: string;
}

export interface Attachment {
  name: string;
  contentType: string;
  file?: string;
}

export interface TraceEvent {
  type: string;
  // context-options
  origin?: string;
  title?: string;
  browserName?: string;
  playwrightVersion?: string;
  platform?: string;
  testTimeout?: number;
  monotonicTime?: number;
  // before / after (шаги теста)
  callId?: string;
  parentId?: string;
  method?: string;
  subtitle?: string; // локатор действия в синтаксисе пользователя
  startTime?: number;
  endTime?: number;
  attachments?: Attachment[];
  // в after — объект ошибки шага, в error — текст финальной ошибки
  error?: { message?: string };
  message?: string;
  stack?: StackFrame[];
  // console / event
  messageType?: string;
  text?: string;
  time?: number;
  params?: { error?: { error?: { message?: string } } };
}

export interface NetworkEntry {
  _monotonicTime: number;
  _resourceType?: string;
  time: number;
  request: { method: string; url: string };
  response: { status: number };
}

export interface RawTrace {
  testEvents: TraceEvent[]; // test.trace — шаги раннера и финальные ошибки
  contextEvents: TraceEvent[]; // N-trace.trace — консоль и ошибки страницы
  network: NetworkEntry[];
  sources: Map<string, string>; // sha1 пути исходника → текст
  attachments: Map<string, string>; // путь в архиве → текст (только text/*)
}

const KEPT_TYPES = new Set(['context-options', 'before', 'after', 'error', 'console', 'event']);
// DOM-снапшоты и кадры экрана — самые тяжёлые строки; пропускаем их без JSON.parse
const HEAVY_PREFIXES = ['{"type":"frame-snapshot"', '{"type":"screencast-frame"', '{"type":"log"', '{"type":"input"'];

const decoder = new TextDecoder();

function parseNdjson<T>(data: Uint8Array | undefined, keep: (line: string) => boolean): T[] {
  if (!data) return [];
  const result: T[] = [];
  for (const line of decoder.decode(data).split('\n')) {
    if (line.trim() && keep(line)) result.push(JSON.parse(line) as T);
  }
  return result;
}

export const isContextTrace = (name: string) => /^\d+-trace\.trace$/.test(name);
const isNetwork = (name: string) => /^\d+-trace\.network$/.test(name);
// Части, которые мы читаем целиком; всё остальное (resources/, картинки) — только по запросу
const isTextPart = (name: string) =>
  name === 'test.trace' || isContextTrace(name) || isNetwork(name) || name.startsWith('src/');

// Трейс как набор файлов: архив trace.zip или та же структура, распакованная в папку
export interface TraceSource {
  // Файлы, имена которых прошли фильтр; имена — пути внутри трейса через '/'
  read(filter: (name: string) => boolean): Record<string, Uint8Array>;
  sha256(): string;
}

export function zipSource(zip: Uint8Array): TraceSource {
  return {
    read: (filter) => unzipSync(zip, { filter: ({ name }) => filter(name) }),
    sha256: () => createHash('sha256').update(zip).digest('hex'),
  };
}

export function dirSource(dir: string): TraceSource {
  // Список файлов с путями через '/' — как в zip, в том числе на Windows
  const names = (readdirSync(dir, { recursive: true }) as string[])
    .map((n) => n.split(path.sep).join('/'))
    .filter((n) => statSync(path.join(dir, n)).isFile())
    .sort();
  const read = (filter: (name: string) => boolean) =>
    Object.fromEntries(names.filter(filter).map((n) => [n, new Uint8Array(readFileSync(path.join(dir, n)))]));
  return {
    read,
    // Хеш по текстовым частям и именам остальных файлов: тяжёлые resources/ не читаем
    sha256: () => {
      const hash = createHash('sha256');
      const texts = read(isTextPart);
      for (const n of names) hash.update(`${n}\n`).update(texts[n] ?? '');
      return hash.digest('hex');
    },
  };
}

export function readTrace(source: TraceSource): RawTrace {
  // Первый проход: только текстовые части. resources/, screencast/ и картинки не распаковываем.
  const files = source.read(isTextPart);
  // Сортировка имён — для стабильного порядка событий между запусками
  const names = Object.keys(files).sort();

  const testEvents = parseNdjson<TraceEvent>(files['test.trace'], () => true);
  const contextEvents = names
    .filter(isContextTrace)
    .flatMap((name) =>
      parseNdjson<TraceEvent>(files[name], (line) => !HEAVY_PREFIXES.some((p) => line.startsWith(p))),
    )
    .filter((e) => KEPT_TYPES.has(e.type));
  const network = names
    .filter(isNetwork)
    .flatMap((name) => parseNdjson<{ snapshot: NetworkEntry }>(files[name], () => true))
    .map((e) => e.snapshot);

  const sources = new Map<string, string>();
  for (const name of names.filter((n) => n.startsWith('src/'))) {
    const sha1 = name.slice('src/'.length).replace(/\.[^.]+$/, '');
    sources.set(sha1, decoder.decode(files[name]));
  }

  // Второй проход: только текстовые вложения (error-context.md и т. п.), скриншоты пропускаем
  const textAttachments = new Set(
    testEvents
      .flatMap((e) => e.attachments ?? [])
      .filter((a) => a.file && a.contentType.startsWith('text/'))
      .map((a) => a.file as string),
  );
  const attachmentFiles = textAttachments.size
    ? source.read((name) => textAttachments.has(name))
    : {};
  const attachments = new Map(Object.entries(attachmentFiles).map(([name, data]) => [name, decoder.decode(data)]));

  return { testEvents, contextEvents, network, sources, attachments };
}
