import { test } from 'node:test';
import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import { strToU8, zipSync } from 'fflate';
import { digestTrace, extractPageSnapshots, sanitizeUrl } from '../src/digest.ts';
import { renderMarkdown } from '../src/render-md.ts';

// Синтетический trace.zip в формате Playwright 1.63 (trace v9)
const ROOT = 'C:\\proj\\';
const SPEC = `${ROOT}tests\\login.spec.ts`;
const PAGE = `${ROOT}src\\pages\\login.page.ts`;
const sha1 = (s: string) => createHash('sha1').update(s).digest('hex');
const ndjson = (events: object[]) => strToU8(events.map((e) => JSON.stringify(e)).join('\n') + '\n');

const ERROR_MSG =
  "TimeoutError: locator.click: Timeout 5000ms exceeded.\nCall log:\n\u001b[2m  - waiting for getByRole('button', { name: 'Войти' })\u001b[22m\n";

function buildTrace({ withErrorContext = true, softErrorWithSameStack = false } = {}): Uint8Array {
  const testTrace = [
    { version: 9, type: 'context-options', origin: 'testRunner', playwrightVersion: '1.63.0', monotonicTime: 1000, wallTime: 1, testTimeout: 30000 },
    { type: 'before', callId: 'hook@1', stepId: 'hook@1', startTime: 1000, class: 'Test', method: 'hook', title: 'Before Hooks', params: {}, stack: [{ file: 'project#chromium', line: 0, column: 0 }] },
    { type: 'after', callId: 'hook@1', endTime: 1100 },
    ...['A', 'B', 'C'].flatMap((title, i) => [
      { type: 'before', callId: `test.step@s${i}`, stepId: `test.step@s${i}`, startTime: 1050 + i, class: 'Test', method: 'test.step', title, params: {}, stack: [] },
      { type: 'after', callId: `test.step@s${i}`, endTime: 1051 + i },
    ]),
    { type: 'before', callId: 'test.step@2', stepId: 'test.step@2', startTime: 1100, class: 'Test', method: 'test.step', title: '1. Логин', params: {}, stack: [] },
    { type: 'before', callId: 'pw:api@3', stepId: 'pw:api@3', parentId: 'test.step@2', startTime: 1200, class: 'Test', method: 'pw:api', title: 'Fill "admin"', params: {}, stack: [] },
    { type: 'after', callId: 'pw:api@3', endTime: 1300 },
    // Пойманная ошибка (try/catch в тесте) — не финальная
    { type: 'before', callId: 'pw:api@4', stepId: 'pw:api@4', parentId: 'test.step@2', startTime: 1300, class: 'Test', method: 'pw:api', title: 'Wait for selector', subtitle: "locator('#spinner')", params: {}, stack: [] },
    { type: 'after', callId: 'pw:api@4', endTime: 1400, error: { message: 'TimeoutError: page.waitForSelector: Timeout 100ms exceeded.' } },
    { type: 'before', callId: 'pw:api@5', stepId: 'pw:api@5', parentId: 'test.step@2', startTime: 1500, class: 'Test', method: 'pw:api', title: 'Click', subtitle: "getByRole('button', { name: 'Войти' })", params: {}, stack: [] },
    { type: 'after', callId: 'pw:api@5', endTime: 6500, error: { message: ERROR_MSG } },
    { type: 'after', callId: 'test.step@2', endTime: 6500, error: { message: ERROR_MSG } },
    { type: 'before', callId: 'attach@x', stepId: 'attach@x', startTime: 6600, class: 'Test', method: 'test.attach', title: 'Attach', params: {}, stack: [] },
    {
      type: 'after',
      callId: 'attach@x',
      endTime: 6600,
      attachments: [
        { name: 'error-context', contentType: 'text/markdown', file: 'attachments/ctx' },
        { name: 'screenshot', contentType: 'image/png', file: 'attachments/shot' },
      ],
    },
    {
      type: 'error',
      message: ERROR_MSG,
      stack: [
        { file: PAGE, line: 3, column: 5, function: 'LoginPage.submit' },
        { file: SPEC, line: 2, column: 3 },
      ],
    },
    // Вторая soft-ошибка с тем же стеком — стек и исходник не должны повторяться
    ...(softErrorWithSameStack
      ? [
          {
            type: 'error',
            message: 'Error: expect(locator).toBeVisible() failed',
            stack: [
              { file: PAGE, line: 3, column: 5, function: 'LoginPage.submit' },
              { file: SPEC, line: 2, column: 3 },
            ],
          },
        ]
      : []),
  ];

  const contextTrace = [
    { version: 9, type: 'context-options', origin: 'library', browserName: 'chromium', playwrightVersion: '1.63.0', platform: 'win32', title: 'login.spec.ts:1 › Логин', monotonicTime: 1000 },
    { type: 'console', messageType: 'error', text: 'Failed to load resource: 500', time: 1450 },
    { type: 'console', messageType: 'error', text: 'Failed to load resource: 500', time: 1460 },
    { type: 'console', messageType: 'log', text: 'шум', time: 1470 },
    { type: 'event', time: 1480, class: 'BrowserContext', method: 'pageError', params: { error: { error: { message: 'boom' } } } },
    { type: 'frame-snapshot', snapshot: { html: ['HTML', {}, 'секретный DOM'] } },
  ];

  const request = (method: string, url: string, status: number, time: number, type = 'xhr') => ({
    type: 'resource-snapshot',
    snapshot: { _monotonicTime: time, _resourceType: type, time: 10, request: { method, url, headers: [{ name: 'Authorization', value: 'Bearer SECRET' }] }, response: { status } },
  });
  const network = [
    request('GET', 'http://app/api/me?token=abc123&lang=ru', 200, 1200),
    request('POST', 'http://app/api/login', 500, 1440),
    request('POST', 'http://app/api/login', 500, 1445),
    // Оборванные запросы (status -1): рядом с ошибкой оставляем, далеко от неё — шум
    request('GET', 'http://app/api/slow', -1, 6400),
    request('GET', 'http://app/api/aborted-far', -1, 40000),
    request('GET', 'http://app/logo.png', 200, 1210, 'image'),
  ];

  const errorContext = [
    '# Instructions', '', '- Following Playwright test failed.', '', '# Page snapshot', '', '```yaml',
    '- generic [ref=e1]:', '  - button "Войти" [disabled] [ref=e2] [cursor=pointer]', '```', '',
    // Playwright кладёт сюда файл верхнего кадра стека
    '# Test source', '', '```ts', '  1 | class LoginPage {', '  2 |   async submit() {',
    '> 3 |     await this.button.click();', '  4 |   }', '```', '',
  ].join('\n');

  return zipSync({
    'test.trace': ndjson(testTrace),
    '0-trace.trace': ndjson(contextTrace),
    '0-trace.network': ndjson(network),
    [`src/${sha1(SPEC)}.ts`]: strToU8("test('Логин', async () => {\n  await login.submit();\n});\n"),
    [`src/${sha1(PAGE)}.ts`]: strToU8('class LoginPage {\n  async submit() {\n    await this.button.click();\n  }\n}\n'),
    ...(withErrorContext ? { 'attachments/ctx': strToU8(errorContext) } : {}),
    'attachments/shot': new Uint8Array([0x89, 0x50, 0x4e, 0x47, 0, 1, 2]),
    'resources/abc.jpeg': new Uint8Array([0xff, 0xd8, 0xff, 0]),
  });
}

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

test('бюджет: отчёт укладывается в лимит, длинные таблицы обрезаются с пометкой', () => {
  const d = digestTrace(buildTrace(), 'trace.zip');
  const full = renderMarkdown(d);
  // error-context, заголовок и стеки обязательны; режутся только таблицы фактов
  const budget = bytes(full) - 150;

  const md = renderMarkdown(d, { budgetBytes: budget });
  assert.ok(bytes(md) <= budget, `${bytes(md)} > ${budget}`);
  assert.match(md, /# Trace facts/);
  assert.match(md, /omitted/);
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
