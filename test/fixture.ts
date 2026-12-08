import { createHash } from 'node:crypto';
import { strToU8, zipSync } from 'fflate';

// Синтетический trace.zip в формате Playwright 1.63 (trace v9)
const ROOT = 'C:\\proj\\';
const SPEC = `${ROOT}tests\\login.spec.ts`;
const PAGE = `${ROOT}src\\pages\\login.page.ts`;
const sha1 = (s: string) => createHash('sha1').update(s).digest('hex');
const ndjson = (events: object[]) => strToU8(events.map((e) => JSON.stringify(e)).join('\n') + '\n');

const ERROR_MSG =
  "TimeoutError: locator.click: Timeout 5000ms exceeded.\nCall log:\n\u001b[2m  - waiting for getByRole('button', { name: 'Войти' })\u001b[22m\n";

export function buildTrace({ withErrorContext = true, softErrorWithSameStack = false, testTimeout = false } = {}): Uint8Array {
  // При таймауте теста Playwright прерывает текущее действие: его ошибка содержит текст таймаута
  const clickError = testTimeout ? 'Error: locator.click: Test timeout of 30000ms exceeded.' : ERROR_MSG;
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
    { type: 'after', callId: 'pw:api@5', endTime: 6500, error: { message: clickError } },
    { type: 'after', callId: 'test.step@2', endTime: 6500, error: { message: clickError } },
    // При таймауте раннер сразу запускает After Hooks (очистку), пока прерванное действие ещё завершается
    ...(testTimeout
      ? [
          { type: 'before', callId: 'hook@9', stepId: 'hook@9', startTime: 5000, class: 'Test', method: 'hook', title: 'After Hooks', params: {}, stack: [] },
          { type: 'before', callId: 'pw:api@10', stepId: 'pw:api@10', parentId: 'hook@9', startTime: 5100, class: 'Test', method: 'pw:api', title: 'Navigate', subtitle: 'localhost/cleanup', params: {}, stack: [] },
          { type: 'after', callId: 'pw:api@10', endTime: 5200 },
          { type: 'after', callId: 'hook@9', endTime: 6550 },
        ]
      : []),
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
    // Таймаут теста: первая финальная ошибка — без стека и без шага с тем же текстом
    ...(testTimeout ? [{ type: 'error', message: '\u001b[31mTest timeout of 30000ms exceeded.\u001b[39m' }] : []),
    {
      type: 'error',
      message: clickError,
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

// Минимальный trace.zip из произвольных событий — для пограничных случаев
export function zipTrace(parts: { test?: object[]; context?: object[]; network?: object[] }): Uint8Array {
  return zipSync({
    ...(parts.test ? { 'test.trace': ndjson(parts.test) } : {}),
    '0-trace.trace': ndjson(parts.context ?? []),
    '0-trace.network': ndjson(parts.network ?? []),
  });
}

// Шаг раннера: пара событий before/after
export function step(
  id: string,
  method: string,
  title: string,
  start: number,
  end: number,
  extra: { parentId?: string; subtitle?: string; error?: string } = {},
): object[] {
  return [
    { type: 'before', callId: id, stepId: id, parentId: extra.parentId, startTime: start, class: 'Test', method, title, subtitle: extra.subtitle, params: {}, stack: [] },
    { type: 'after', callId: id, endTime: end, ...(extra.error ? { error: { message: extra.error } } : {}) },
  ];
}

export const runnerOptions = { version: 9, type: 'context-options', origin: 'testRunner', playwrightVersion: '1.63.0', monotonicTime: 0, testTimeout: 30000 };
