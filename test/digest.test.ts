import { test } from 'node:test';
import assert from 'node:assert/strict';
import { digestToJson, digestTrace, extractPageSnapshots, sanitizeUrl } from '../src/digest.ts';
import { renderMarkdown } from '../src/render-md.ts';
import { buildTrace } from './fixture.ts';

test('собирает факты о падении из trace.zip', () => {
  const d = digestTrace(buildTrace(), 'trace.zip');

  assert.equal(d.test.title, 'login.spec.ts:1 › Логин');
  assert.equal(d.test.playwrightVersion, '1.63.0');
  assert.equal(d.test.browser, 'chromium');
  assert.equal(d.test.status, 'failed');

  // Финальная ошибка: без ANSI, с относительными путями и фрагментом исходника
  assert.equal(d.errors.length, 1);
  const [err] = d.errors;
  assert.ok(err.message.startsWith('TimeoutError: locator.click'));
  assert.ok(!err.message.includes('\u001b'));
  assert.deepEqual(err.stack, ['src/pages/login.page.ts:3:5 LoginPage.submit', 'tests/login.spec.ts:2:3']);
  assert.equal(err.atMs, 5500);
  assert.equal(err.sources[0].file, 'src/pages/login.page.ts');
  assert.match(err.sources[0].excerpt, /> 3 \|     await this\.button\.click\(\);/);
  assert.equal(err.sources.at(-1)?.file, 'tests/login.spec.ts');

  // Пойманные ошибки отдельно от финальной, с действием и локатором
  assert.deepEqual(d.caughtErrors, [
    { firstAtMs: 400, count: 1, action: "Wait for selector locator('#spinner')", message: 'TimeoutError: page.waitForSelector: Timeout 100ms exceeded.' },
  ]);

  // Шаги: только упавший и два предыдущих, пропуск отмечен
  assert.deepEqual(
    d.steps.map((s) => [s.title, s.failed, s.skippedBefore]),
    [['B', false, 2], ['C', false, undefined], ['1. Логин', true, undefined]],
  );

  // Последние действия до падения, упавшее — с ошибкой
  assert.deepEqual(
    d.lastActions.map((a) => a.title),
    ['Fill "admin"', "Wait for selector locator('#spinner')", "Click getByRole('button', { name: 'Войти' })"],
  );
  assert.equal(d.lastActions.at(-1)?.step, '1. Логин');

  // Сеть: упавшие запросы сгруппированы, секреты в query замаскированы
  // nearError — номер ошибки, рядом с упавшим действием которой случился запрос
  assert.deepEqual(d.network.failed, [
    { atMs: 440, method: 'POST', status: 500, url: 'http://app/api/login', count: 2, nearError: 1 },
    { atMs: 5400, method: 'GET', status: -1, url: 'http://app/api/slow', count: 1, nearError: 1 },
  ]);
  assert.equal(sanitizeUrl('http://u:p@app/api/me?token=abc123&lang=ru'), 'http://app/api/me?token=***&lang=ru');

  // Консоль: только ошибки/предупреждения и pageError, с подсчётом повторов
  assert.deepEqual(
    d.console.map((c) => [c.level, c.text, c.count, c.nearError]),
    [['error', 'Failed to load resource: 500', 2, 1], ['pageerror', 'boom', 1, 1]],
  );

  // ARIA-снапшот из error-context: без [ref=...] и без пустых обёрток generic
  assert.equal(err.pageSnapshot?.text, '- button "Войти" [disabled] [cursor=pointer]');
});

test('снапшоты из error-context: секция Page snapshot или блок после каждой ошибки', () => {
  const single = '# Error details\n\n```\nTimeoutError\n```\n\n# Page snapshot\n\n```yaml\n- text: A\n```\n';
  assert.deepEqual(extractPageSnapshots(single).map((s) => s.text), ['- text: A']);

  const perError = [
    '# Error details', '', '```', 'Error: 1', '```', '', '```yaml', '- text: A', '```', '',
    '```', 'Error: 2', '```', '', '```yaml', '- generic:', '  - generic [cursor=pointer]:', '    - text: B', '```', '',
    '# Test source', '', '```ts', "test('x', () => {});", '```',
  ].join('\r\n');
  assert.deepEqual(
    extractPageSnapshots(perError).map((s) => s.text),
    ['- text: A', '- generic [cursor=pointer]:\n  - text: B'],
  );
});

test('не пропускает бинарные данные и секреты в вывод', () => {
  const d = digestTrace(buildTrace(), 'trace.zip');
  const out = JSON.stringify(d) + renderMarkdown(d);
  assert.ok(!out.includes('SECRET'));
  assert.ok(!out.includes('abc123'));
  assert.ok(!out.includes('секретный DOM'));
  assert.ok(!/[\u0000-\u0008]/.test(out));
});

test('результат детерминирован', () => {
  const zip = buildTrace();
  const a = digestTrace(zip, 'trace.zip');
  const b = digestTrace(zip, 'trace.zip');
  assert.deepEqual(a, b);
  assert.equal(renderMarkdown(a), renderMarkdown(b));
});

const bytes = (s: string) => Buffer.byteLength(s, 'utf8');

test('с error-context: он идёт первым без изменений, дальше только недостающие факты', () => {
  const d = digestTrace(buildTrace(), 'trace.zip');
  assert.ok(d.errorContext?.startsWith('# Instructions'));
  const md = renderMarkdown(d);

  assert.ok(md.startsWith(d.errorContext as string));
  const facts = md.slice((d.errorContext as string).length);
  assert.match(facts, /^\n# Trace facts/);
  // Не дублируем: снапшот, текст ошибки и исходник файла из # Test source
  assert.ok(!facts.includes('button "Войти"'));
  assert.ok(!facts.includes('waiting for getByRole'));
  assert.ok(!facts.includes('login.page.ts:3`'));
  // Дополняем: стек, строка spec, сеть, консоль, действия
  assert.match(facts, /tests\/login\.spec\.ts:2:3/);
  assert.match(facts, /Source `tests\/login\.spec\.ts:2`/);
  assert.match(facts, /http:\/\/app\/api\/login/);
  assert.match(facts, /Failed to load resource: 500/);
  assert.match(facts, /Wait for selector/);
});

test('без error-context: полный отчёт с текстом ошибки и исходниками', () => {
  const d = digestTrace(buildTrace({ withErrorContext: false }), 'trace.zip');
  assert.equal(d.errorContext, undefined);
  const md = renderMarkdown(d);
  assert.match(md, /waiting for getByRole/);
  assert.match(md, /Source `src\/pages\/login\.page\.ts:3`/);
});

test('бюджет ограничивает только нашу часть: длинные таблицы обрезаются с пометкой', () => {
  const d = digestTrace(buildTrace(), 'trace.zip');
  const facts = (md: string) => md.slice(md.indexOf('\n# Trace facts'));
  // Заголовок и стеки обязательны; режутся только таблицы фактов
  const budget = bytes(facts(renderMarkdown(d))) - 150;

  const md = renderMarkdown(d, { budgetBytes: budget });
  assert.ok(bytes(facts(md)) <= budget, `${bytes(facts(md))} > ${budget}`);
  assert.match(md, /omitted/);
});

test('большой error-context не вытесняет факты: он в бюджет не входит', () => {
  const d = digestTrace(buildTrace(), 'trace.zip');
  // Как в реальном прогоне: Playwright кладёт в error-context весь spec-файл
  d.errorContext = `${d.errorContext}\n# Test source\n\n${'// строка spec-файла\n'.repeat(3000)}`;
  const md = renderMarkdown(d, { budgetBytes: 16 * 1024 });
  assert.ok(md.startsWith(d.errorContext));
  assert.match(md, /## Last actions before failure/);
  assert.doesNotMatch(md, /omitted/);
});

test('soft-ошибки с одинаковым стеком: стек и исходник выводятся один раз', () => {
  const d = digestTrace(buildTrace({ softErrorWithSameStack: true }), 'trace.zip');
  assert.equal(d.errors.length, 2);
  const facts = renderMarkdown(d).split('# Trace facts')[1];
  assert.equal(facts.split('Stack:').length - 1, 1);
  assert.match(facts, /### Error 2 .*\n\nSame stack and source as error 1\./);
});

test('пометка near error в таблицах сети и консоли', () => {
  const facts = renderMarkdown(digestTrace(buildTrace(), 'trace.zip')).split('# Trace facts')[1];
  assert.match(facts, /\| 0\.4s \| 2 \| POST \| 500 \| http:\/\/app\/api\/login \| error 1 \|/);
  assert.match(facts, /\| 0\.5s \| 1 \| pageerror \| boom \| error 1 \|/);
});

test('таймаут теста: время ошибки — момент таймаута (начало After Hooks), очистка не в последних действиях', () => {
  const d = digestTrace(buildTrace({ testTimeout: true }), 'trace.zip');
  assert.equal(d.errors[0].message, 'Test timeout of 30000ms exceeded.');
  assert.equal(d.errors[0].atMs, 4000);
  // Последнее действие — то, что висело в момент таймаута, а не навигация из очистки
  assert.equal(d.lastActions.at(-1)?.title, "Click getByRole('button', { name: 'Войти' })");
  // Ошибка прерванного действия получает своё время
  assert.equal(d.errors[1].atMs, 5500);
});

test('JSON: снимок страницы не дублируется — он уже есть в errorContext', () => {
  const d = digestTrace(buildTrace(), 'trace.zip');
  assert.ok(d.errors[0].pageSnapshot);
  const json = JSON.parse(digestToJson(d));
  assert.equal(json.errorContext, d.errorContext);
  assert.equal(json.errors[0].pageSnapshot, undefined);
  assert.deepEqual(json.lastActions, JSON.parse(JSON.stringify(d.lastActions)));
});
