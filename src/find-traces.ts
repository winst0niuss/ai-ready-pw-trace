import { open, readdir, readFile, stat } from 'node:fs/promises';
import path from 'node:path';
import { unzipSync } from 'fflate';
import { isContextTrace } from './read-trace.ts';

export interface FoundTrace {
  path: string;
  kind: 'zip' | 'dir';
  name: string; // имя отчёта без расширения, уникальное в прогоне
}

export interface FindResult {
  traces: FoundTrace[];
  skipped: string[]; // zip-архивы, которые не являются трейсами
}

const isTraceFile = (name: string) => name === 'test.trace' || isContextTrace(name);

// Имена файлов из оглавления zip (central directory) — читаем только конец файла,
// чтобы не загружать в память посторонние архивы на сотни МБ
async function zipEntryNames(file: string): Promise<string[]> {
  const handle = await open(file, 'r');
  try {
    const { size } = await handle.stat();
    const tailSize = Math.min(size, 22 + 0xffff); // запись конца оглавления + максимальный комментарий
    const tail = Buffer.alloc(tailSize);
    await handle.read(tail, 0, tailSize, size - tailSize);
    const eocd = tail.lastIndexOf(Buffer.from([0x50, 0x4b, 0x05, 0x06]));
    if (eocd < 0) return [];
    const cdSize = tail.readUInt32LE(eocd + 12);
    const cdOffset = tail.readUInt32LE(eocd + 16);
    // ZIP64 (архивы > 4 ГБ) — редкость; разбираем такой архив целиком через fflate
    if (cdOffset === 0xffffffff || cdSize === 0xffffffff) {
      const names: string[] = [];
      unzipSync(await readFile(file), { filter: ({ name }) => (names.push(name), false) });
      return names;
    }
    const cd = Buffer.alloc(cdSize);
    await handle.read(cd, 0, cdSize, cdOffset);
    const names: string[] = [];
    for (let p = 0; p + 46 <= cd.length && cd.readUInt32LE(p) === 0x02014b50; ) {
      const nameLength = cd.readUInt16LE(p + 28);
      names.push(cd.toString('utf8', p + 46, p + 46 + nameLength));
      p += 46 + nameLength + cd.readUInt16LE(p + 30) + cd.readUInt16LE(p + 32);
    }
    return names;
  } finally {
    await handle.close();
  }
}

export async function isTraceZip(file: string): Promise<boolean> {
  return (await zipEntryNames(file)).some(isTraceFile);
}

// Обходит входные пути: zip-трейсы, распакованные трейсы (папка с test.trace) и папки артефактов
// на любой глубине. Порядок стабилен: записи папок сортируются.
export async function findTraces(inputs: string[]): Promise<FindResult> {
  const traces: { path: string; kind: FoundTrace['kind'] }[] = [];
  const skipped: string[] = [];

  async function visit(p: string, explicit: boolean): Promise<void> {
    const info = await stat(p);
    if (info.isDirectory()) {
      const entries = (await readdir(p, { withFileTypes: true })).sort((a, b) => a.name.localeCompare(b.name));
      if (entries.some((e) => e.isFile() && isTraceFile(e.name))) {
        traces.push({ path: p, kind: 'dir' });
        return;
      }
      for (const e of entries) {
        if (e.name === 'node_modules' || e.name.startsWith('.')) continue;
        if (e.isDirectory() || e.name.endsWith('.zip')) await visit(path.join(p, e.name), false);
      }
      return;
    }
    // Файл, указанный явно, разбираем как есть — ошибку формата покажет разбор
    if (explicit || (await isTraceZip(p))) traces.push({ path: p, kind: 'zip' });
    else skipped.push(p);
  }

  for (const input of inputs) await visit(input, true);
  return { traces: withUniqueNames(traces), skipped };
}

// Имя отчёта: имя архива или папки; у test-results/<тест>/trace.zip — имя папки теста.
// Совпадения получают суффикс -2, -3… в порядке обхода.
function withUniqueNames(traces: { path: string; kind: FoundTrace['kind'] }[]): FoundTrace[] {
  const used = new Set<string>(['index']); // index.md — сводка прогона
  return traces.map((t) => {
    let base = path.basename(t.path).replace(/\.zip$/i, '');
    if (base === 'trace') base = path.basename(path.dirname(t.path));
    let name = base;
    for (let i = 2; used.has(name); i++) name = `${base}-${i}`;
    used.add(name);
    return { ...t, name };
  });
}
