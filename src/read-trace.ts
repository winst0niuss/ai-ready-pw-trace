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

const isContextTrace = (name: string) => /^\d+-trace\.trace$/.test(name);
const isNetwork = (name: string) => /^\d+-trace\.network$/.test(name);

export function readTrace(zip: Uint8Array): RawTrace {
  // Первый проход: только текстовые части. resources/, screencast/ и картинки не распаковываем.
  const files = unzipSync(zip, {
    filter: ({ name }) => name === 'test.trace' || isContextTrace(name) || isNetwork(name) || name.startsWith('src/'),
  });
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
    ? unzipSync(zip, { filter: ({ name }) => textAttachments.has(name) })
    : {};
  const attachments = new Map(Object.entries(attachmentFiles).map(([name, data]) => [name, decoder.decode(data)]));

  return { testEvents, contextEvents, network, sources, attachments };
}
