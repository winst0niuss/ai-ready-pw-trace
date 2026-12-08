import type { Digest } from './digest.ts';

// Заголовки на английском: отчёт читает агент, кириллица дороже по токенам
const sec = (ms: number | undefined) => (ms === undefined ? '?' : `${(ms / 1000).toFixed(1)}s`);
// Длительности короче секунды — в мс, иначе быстрые запросы выглядят как 0.0s
const took = (ms: number) => (ms < 1000 ? `${ms}ms` : sec(ms));
const cell = (s: string | number | undefined) => String(s ?? '').replace(/\|/g, '\\|').replace(/\r?\n/g, ' ');
// Ограждение блока кода длиннее любой последовательности ``` внутри текста
const fence = (text: string, lang = '') => {
  const longest = Math.max(2, ...(text.match(/`+/g) ?? []).map((m) => m.length));
  const marks = '`'.repeat(longest + 1);
  return `${marks}${lang}\n${text}\n${marks}`;
};

function table(headers: string[], rows: (string | number | undefined)[][]): string {
  return [
    `| ${headers.join(' | ')} |`,
    `|${headers.map(() => '---').join('|')}|`,
    ...rows.map((r) => `| ${r.map(cell).join(' | ')} |`),
  ].join('\n');
}

export function renderMarkdown(d: Digest): string {
  const out: string[] = [];
  const t = d.test;

  out.push(`# Playwright trace digest: ${t.title}`);
  out.push(
    [
      `- status: ${t.status}, duration: ${sec(t.durationMs)}${t.timeoutMs ? `, timeout: ${sec(t.timeoutMs)}` : ''}`,
      `- playwright: ${t.playwrightVersion ?? '?'}, browser: ${t.browser ?? '?'}, platform: ${t.platform ?? '?'}`,
      `- source: ${d.source.file} (sha256 ${d.source.sha256.slice(0, 12)}), schema v${d.schemaVersion}`,
      `- times are relative to test start`,
    ].join('\n'),
  );

  out.push(`## Errors (${d.errors.length})`);
  if (!d.errors.length) out.push('No final errors.');
  d.errors.forEach((e, i) => {
    out.push(`### Error ${i + 1} at ${sec(e.atMs)}`);
    out.push(fence(e.message, 'text'));
    if (e.stack.length) out.push(`Stack:\n${e.stack.map((s) => `- ${s}`).join('\n')}`);
    for (const s of e.sources) out.push(`Source \`${s.file}:${s.line}\`:\n${fence(s.excerpt)}`);
    if (e.pageSnapshot) {
      const p = e.pageSnapshot;
      const note = p.truncated ? ` (first ${p.text.split('\n').length} of ${p.totalLines} lines)` : '';
      out.push(`Page ARIA snapshot at this error${note}:\n${fence(p.text, 'yaml')}`);
    }
  });

  if (d.lastActions.length) {
    out.push(`## Last actions before failure`);
    out.push(
      table(
        ['at', 'test step', 'action', 'took', 'error'],
        // Шаг теста пишем только при смене — длинные названия не повторяются в каждой строке
        d.lastActions.map((a, i) => [
          sec(a.atMs),
          a.step === d.lastActions[i - 1]?.step ? '' : a.step,
          a.title,
          took(a.durationMs),
          a.error,
        ]),
      ),
    );
  }

  if (d.caughtErrors.length) {
    out.push(`## Earlier errors that did not fail the test`);
    out.push(table(['first at', 'count', 'message'], d.caughtErrors.map((e) => [sec(e.firstAtMs), e.count, e.message])));
  }

  if (d.network.failed.length) {
    out.push(`## Failed requests (status >= 400 or no response)`);
    out.push(
      table(
        ['first at', 'count', 'method', 'status', 'url'],
        d.network.failed.map((r) => [sec(r.atMs), r.count, r.method, r.status, r.url]),
      ),
    );
  }

  if (d.network.recentApi.length) {
    out.push(`## Last API requests before failure`);
    out.push(
      table(
        ['last at', 'count', 'method', 'status', 'took', 'url'],
        d.network.recentApi.map((r) => [sec(r.lastAtMs), r.count, r.method, r.status, took(r.durationMs), r.url]),
      ),
    );
  }

  if (d.console.length) {
    out.push(`## Console errors and page errors`);
    out.push(table(['first at', 'count', 'level', 'text'], d.console.map((c) => [sec(c.atMs), c.count, c.level, c.text])));
  }

  if (d.steps.length) {
    out.push(`## Test steps`);
    out.push(
      d.steps.map((s) => `${'  '.repeat(s.depth)}- ${s.failed ? '✗' : '✓'} ${s.title} (${sec(s.durationMs)})`).join('\n'),
    );
  }

  out.push(
    `## Stats\n- steps: ${d.stats.steps}, actions: ${d.stats.actions}, requests: ${d.stats.requests}`,
  );

  return `${out.join('\n\n')}\n`;
}
