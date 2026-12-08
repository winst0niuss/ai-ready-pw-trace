import { cmp, type Digest } from './digest.ts';

export interface IndexEntry {
  name: string; // имя отчёта без .md
  digest: Digest;
}

const cell = (s: string | number) => String(s).replace(/\|/g, '\\|').replace(/\r?\n/g, ' ');

const firstLine = (s: string) => s.split('\n')[0].trim().slice(0, 160);

// Место первой ошибки: верхний кадр стека без колонки, например `src/pages/login.page.ts:3`
function errorPlace(d: Digest): string {
  const top = d.errors[0]?.stack[0];
  return top?.match(/^(.*?:\d+):\d+/)?.[1] ?? 'no stack';
}

const REPORT_NOTE = {
  json: 'Each <name>.json holds the trace’s error-context.md (field `errorContext`) plus facts from the trace.',
  md: 'Each <name>.md is the trace’s error-context.md plus facts from the trace.',
};

// Сводка прогона: агент сначала читает её и выбирает, какие отчёты открыть.
// ext — формат отчётов по трейсам, на них ведут ссылки.
export function renderIndex(entries: IndexEntry[], ext: 'json' | 'md'): string {
  // <…> — ссылка Markdown, которая работает и с пробелами в имени
  const link = (name: string) => `[${name}.${ext}](<${name}.${ext}>)`;
  // Упавшие первыми, затем по тесту — ретраи и проекты одного теста оказываются рядом
  const sorted = [...entries].sort(
    (a, b) =>
      Number(a.digest.test.status === 'passed') - Number(b.digest.test.status === 'passed') ||
      cmp(a.digest.test.title, b.digest.test.title) ||
      cmp(a.name, b.name),
  );
  const failed = sorted.filter((e) => e.digest.errors.length);
  const count = (status: string) => entries.filter((e) => e.digest.test.status === status).length;

  // Одинаковая первая ошибка в одном месте кода у нескольких трейсов — вероятно, общая причина
  const groups = new Map<string, IndexEntry[]>();
  for (const e of failed) {
    const key = `${errorPlace(e.digest)}\n${firstLine(e.digest.errors[0].message)}`;
    groups.set(key, [...(groups.get(key) ?? []), e]);
  }
  const repeated = [...groups.entries()]
    .filter(([, items]) => items.length > 1)
    .sort(([ka, a], [kb, b]) => b.length - a.length || cmp(ka, kb));

  const out = [
    '# Playwright run digest',
    '',
    `${entries.length} traces: ${failed.length} failed, ${count('passed')} passed${count('unknown') ? `, ${count('unknown')} unknown` : ''}. ${REPORT_NOTE[ext]}`,
  ];
  if (repeated.length) {
    out.push('', '## Same first error in several traces', '');
    for (const [key, items] of repeated) {
      const [place, message] = key.split('\n');
      const tests = new Set(items.map((e) => e.digest.test.title)).size;
      out.push(
        `- ${items.length} traces (${tests} test${tests > 1 ? 's' : ''}) at \`${place}\`: ${message} — ` +
          items.map((e) => link(e.name)).join(', '),
      );
    }
  }
  out.push('', '## Traces', '', '| status | test | errors | first error | at | report |', '|---|---|---|---|---|---|');
  for (const e of sorted) {
    const d = e.digest;
    const first = d.errors[0];
    out.push(
      `| ${[
        d.test.status,
        cell(d.test.title),
        d.errors.length,
        first ? cell(firstLine(first.message)) : '',
        first ? `\`${errorPlace(d)}\`` : '',
        link(e.name),
      ].join(' | ')} |`,
    );
  }
  return `${out.join('\n')}\n`;
}
