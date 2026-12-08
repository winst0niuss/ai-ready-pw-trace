import type { Digest } from './digest.ts';

// Лимит нашей части отчёта. error-context.md в него не входит: его размер задаёт Playwright
// (весь spec-файл в # Test source бывает 12–14 КБ), и он не должен вытеснять факты.
export const DEFAULT_BUDGET_BYTES = 16 * 1024;

export interface RenderOptions {
  budgetBytes?: number;
}

// Заголовки на английском: отчёт читает агент, кириллица дороже по токенам
const sec = (ms: number | undefined) => (ms === undefined ? '?' : `${(ms / 1000).toFixed(1)}s`);
// Длительности короче секунды — в мс, иначе быстрые запросы выглядят как 0.0s
const took = (ms: number) => (ms < 1000 ? `${ms}ms` : sec(ms));
const bytes = (s: string) => Buffer.byteLength(s, 'utf8');
const cell = (s: string | number | undefined) => String(s ?? '').replace(/\|/g, '\\|').replace(/\r?\n/g, ' ');
// Ограждение блока кода длиннее любой последовательности ``` внутри текста
const fence = (text: string, lang = '') => {
  const longest = Math.max(2, ...(text.match(/`+/g) ?? []).map((m) => m.length));
  const marks = '`'.repeat(longest + 1);
  return `${marks}${lang}\n${text}\n${marks}`;
};
const table = (headers: string[], rows: (string | number | undefined)[][]) =>
  [
    `| ${headers.join(' | ')} |`,
    `|${headers.map(() => '---').join('|')}|`,
    ...rows.map((r) => `| ${r.map(cell).join(' | ')} |`),
  ].join('\n');

// --- секции с бюджетом ---

// Секция умеет отрисовать только n своих строк: первые (keep: 'first') или последние ('last')
interface Section {
  title: string;
  total: number;
  dropped?: number; // строки, отброшенные лимитами при разборе (Digest.omitted)
  keep: 'first' | 'last';
  render: (n: number) => string;
}

function section<T>(
  title: string,
  items: T[],
  keep: Section['keep'],
  toText: (items: T[]) => string,
  dropped?: number,
): Section {
  return {
    title,
    dropped,
    total: items.length,
    keep,
    render: (n) => toText(keep === 'last' ? items.slice(items.length - n) : items.slice(0, n)),
  };
}

function sectionBlock(s: Section, n: number): string {
  const omitted = s.total - n;
  const budgetNote = omitted ? `\n\n_${omitted} ${s.keep === 'last' ? 'earlier' : 'more'} rows omitted to fit the budget_` : '';
  const limitNote = s.dropped ? `\n\n_${s.dropped} more rows dropped by limits_` : '';
  const note = budgetNote + limitNote;
  return `\n## ${s.title}\n\n${s.render(n)}${note}\n`;
}

// Добавляет секции по порядку важности; не влезающую — укорачивает, совсем не влезающую — пропускает.
// prefix — наша обязательная часть (заголовок, ошибки); в бюджет входит вместе с секциями.
function appendWithinBudget(prefix: string, sections: Section[], budget: number): string {
  const present = sections.filter((x) => x.total > 0);
  const skippedNote = (titles: string[]) => `\n_Sections omitted to fit the budget: ${titles.join('; ')}_\n`;
  // Место под пометку о пропусках резервируем заранее, чтобы потеря данных не была молчаливой
  const reserve = bytes(skippedNote(present.map((s) => s.title)));
  let out = prefix;
  const skipped: string[] = [];
  for (const s of present) {
    let added = false;
    for (let n = s.total; n >= 1 && !added; n--) {
      const block = sectionBlock(s, n);
      if (bytes(out) + bytes(block) + reserve <= budget) {
        out += block;
        added = true;
      }
    }
    if (!added) skipped.push(s.title);
  }
  return skipped.length ? out + skippedNote(skipped) : out;
}

const nearLabel = (error: number | undefined) => (error ? `error ${error}` : '');
const NEAR_NOTE =
  '`near: error N` — the event happened from 10 s before the failing action of error N until 2 s after it ended.';

// Строки вида `> 73  |     код` — отмеченная строка в блоке исходника
const markedLines = (text: string) =>
  new Set([...text.matchAll(/^>\s*(\d+)\s*\|(.*)$/gm)].map((m) => `${m[1]}|${m[2].trim()}`));

// --- части отчёта ---

function testSummary(d: Digest): string {
  const t = d.test;
  return [
    `- test: ${t.title}`,
    `- status: ${t.status}, duration: ${sec(t.durationMs)}${t.timeoutMs ? `, timeout: ${sec(t.timeoutMs)}` : ''}`,
    `- playwright: ${t.playwrightVersion ?? '?'}, browser: ${t.browser ?? '?'}, platform: ${t.platform ?? '?'}`,
    `- trace: ${d.source.file} (sha256 ${d.source.sha256.slice(0, 12)}), ${d.stats.steps} steps, ${d.stats.actions} actions, ${d.stats.requests} requests`,
    `- times are relative to test start; ${NEAR_NOTE}`,
  ].join('\n');
}

// Ошибки: в режиме дополнения — только время, стек и исходники, которых нет в error-context
function errorsBlock(d: Digest, complement: boolean): string {
  const shown = complement ? markedLines(d.errorContext ?? '') : new Set<string>();
  const out: string[] = [complement ? '## Errors: timing and full stack' : `## Errors (${d.errors.length})`];
  if (!d.errors.length) out.push('No final errors.');
  d.errors.forEach((e, i) => {
    const firstLine = e.message.split('\n')[0].slice(0, 160);
    out.push(complement ? `### Error ${i + 1} at ${sec(e.atMs)}: ${firstLine}` : `### Error ${i + 1} at ${sec(e.atMs)}`);
    if (!complement) out.push(fence(e.message, 'text'));
    // Soft-ошибки в цикле часто имеют одинаковый стек — не повторяем его и исходники
    const sameAs = d.errors.findIndex((other, j) => j < i && other.stack.length && other.stack.join('\n') === e.stack.join('\n'));
    if (sameAs >= 0) out.push(`Same stack and source as error ${sameAs + 1}.`);
    else if (e.stack.length) out.push(`Stack:\n${e.stack.map((s) => `- ${s}`).join('\n')}`);
    for (const s of sameAs >= 0 ? [] : e.sources) {
      const alreadyShown = [...markedLines(s.excerpt)].some((line) => shown.has(line));
      if (!alreadyShown) out.push(`Source \`${s.file}:${s.line}\`:\n${fence(s.excerpt)}`);
    }
  });
  if (d.omitted?.errors) out.push(`_${d.omitted.errors} more errors omitted (limit ${d.errors.length})_`);
  return out.join('\n\n');
}

// Секции в порядке важности для поиска причины: при нехватке бюджета режутся последние
function factSections(d: Digest): Section[] {
  return [
    section('Last actions before failure', d.lastActions, 'last', (items) =>
      table(
        ['at', 'test step', 'action', 'took', 'error'],
        // Шаг теста пишем только при смене — длинные названия не повторяются в каждой строке
        items.map((a, i) => [sec(a.atMs), a.step === items[i - 1]?.step ? '' : a.step, a.title, took(a.durationMs), a.error]),
      ),
    ),
    section('Failed requests (status >= 400; no response only near an error)', d.network.failed, 'first', (items) =>
      table(
        ['first at', 'count', 'method', 'status', 'url', 'near'],
        items.map((r) => [sec(r.atMs), r.count, r.method, r.status, r.url, nearLabel(r.nearError)]),
      ),
      d.omitted?.failedRequests,
    ),
    section('Console errors and page errors', d.console, 'first', (items) =>
      table(
        ['first at', 'count', 'level', 'text', 'near'],
        items.map((c) => [sec(c.atMs), c.count, c.level, c.text, nearLabel(c.nearError)]),
      ),
      d.omitted?.console,
    ),
    section(
      'Earlier errors that did not fail the test',
      d.caughtErrors,
      'last',
      (items) =>
        table(['first at', 'count', 'action', 'error'], items.map((e) => [sec(e.firstAtMs), e.count, e.action, e.message])),
      d.omitted?.caughtErrors,
    ),
    section('Failed test steps and the steps right before them', d.steps, 'last', (items) =>
      items
        .flatMap((s) => [
          ...(s.skippedBefore ? [`${'  '.repeat(s.depth)}- … ${s.skippedBefore} passed step(s)`] : []),
          `${'  '.repeat(s.depth)}- ${s.failed ? '✗' : '✓'} ${s.title} (${sec(s.durationMs)})`,
        ])
        .join('\n'),
    ),
  ];
}

export function renderMarkdown(d: Digest, options: RenderOptions = {}): string {
  const budget = options.budgetBytes ?? DEFAULT_BUDGET_BYTES;

  // Есть error-context.md — он идёт первым без изменений, мы дописываем только недостающее
  if (d.errorContext) {
    const ctx = d.errorContext.endsWith('\n') ? d.errorContext : `${d.errorContext}\n`;
    const intro = `\n# Trace facts (ai-ready-pw-trace)\n\nFacts from the same trace that the sections above do not contain.\n\n${testSummary(d)}\n\n${errorsBlock(d, true)}\n`;
    return ctx + appendWithinBudget(intro, factSections(d), budget);
  }

  const intro = `# Playwright trace digest: ${d.test.title}\n\n${testSummary(d)}\n\n${errorsBlock(d, false)}\n`;
  return appendWithinBudget(intro, factSections(d), budget);
}
