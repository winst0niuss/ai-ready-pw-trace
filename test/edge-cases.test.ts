import { test } from 'node:test';
import assert from 'node:assert/strict';
import { digestToJson, digestTrace, sanitizeUrl } from '../src/digest.ts';
import { renderMarkdown } from '../src/render-md.ts';
import { runnerOptions, step, zipTrace } from './fixture.ts';

const request = (url: string, status: number, time: number) => ({
  type: 'resource-snapshot',
  snapshot: { _monotonicTime: time, time: 1, request: { method: 'GET', url }, response: { status } },
});

test('секреты: значение Fill в поле пароля и токены в тексте действий, ошибок и консоли маскируются', () => {
  const zip = zipTrace({
    test: [
      runnerOptions,
      ...step('a1', 'pw:api', 'Fill "hunter2"', 100, 200, { subtitle: "getByLabel('Password')" }),
      ...step('a2', 'pw:api', 'Fill "Иванов"', 200, 300, { subtitle: "getByLabel('Фамилия')" }),
      ...step('a3', 'pw:api', 'Navigate localhost:3000/reset?token=abc123&lang=ru', 300, 400, {
        error: 'Error: page.goto: net::ERR at http://app/reset?token=abc123',
      }),
      { type: 'error', message: 'Error: page.goto: net::ERR at http://app/reset?token=abc123' },
    ],
    context: [{ type: 'console', messageType: 'error', text: 'GET /api?access_token=zzz 401', time: 350 }],
  });
  const d = digestTrace(zip, 'trace.zip');
  const out = digestToJson(d) + renderMarkdown(d);
  assert.doesNotMatch(out, /hunter2|abc123|zzz/);
  assert.match(out, /Fill "\*\*\*" getByLabel\('Password'\)/);
  // Обычные поля не маскируются: введённые данные помогают в разборе
  assert.match(out, /Fill "Иванов"/);
});

test('секреты: чувствительным считается имя параметра целиком, а не подстрока', () => {
  const url = sanitizeUrl('http://app/?access_token=1&apiKey=2&session_id=3&keyword=4&postcode=5&design=6');
  assert.equal(url, 'http://app/?access_token=***&apiKey=***&session_id=***&keyword=4&postcode=5&design=6');
});

test('лимиты: число финальных ошибок ограничено, отброшенное посчитано', () => {
  const errors = Array.from({ length: 50 }, (_, i) => ({ type: 'error', message: `Error: soft ${i}` }));
  const d = digestTrace(zipTrace({ test: [runnerOptions, ...errors] }), 'trace.zip');
  assert.equal(d.errors.length, 20);
  assert.equal(d.omitted?.errors, 30);
  assert.match(renderMarkdown(d), /30 more errors omitted/);
});

test('soft-ошибки с одинаковым текстом получают время своих действий, а не первого', () => {
  const msg = 'Error: expect(locator).toBeVisible() failed';
  const d = digestTrace(
    zipTrace({
      test: [
        runnerOptions,
        ...step('e1', 'expect', 'Expect "soft toBeVisible"', 0, 1000, { error: msg }),
        ...step('e2', 'expect', 'Expect "soft toBeVisible"', 1000, 2000, { error: msg }),
        { type: 'error', message: msg },
        { type: 'error', message: msg },
      ],
    }),
    'trace.zip',
  );
  assert.deepEqual(
    d.errors.map((e) => e.atMs),
    [1000, 2000],
  );
});

test('лимиты сети и консоли: события рядом с ошибкой не вытесняются ранним шумом', () => {
  const noise = Array.from({ length: 25 }, (_, i) => request(`http://app/analytics/${i}`, 404, 10 + i));
  const d = digestTrace(
    zipTrace({
      test: [runnerOptions, ...step('a1', 'pw:api', 'Click', 50_000, 51_000, { error: 'Error: boom' }), { type: 'error', message: 'Error: boom' }],
      network: [...noise, request('http://app/api/save', 500, 50_500)],
    }),
    'trace.zip',
  );
  assert.equal(d.network.failed.length, 20);
  assert.ok(d.network.failed.some((r) => r.status === 500 && r.nearError === 1));
  assert.equal(d.omitted?.failedRequests, 6);
  // Порядок вывода — по времени
  assert.deepEqual(d.network.failed.map((r) => r.atMs), [...d.network.failed.map((r) => r.atMs)].sort((a, b) => a - b));
});

test('пойманные ошибки: при переполнении остаются последние — ближе к падению', () => {
  const caught = Array.from({ length: 12 }, (_, i) =>
    step(`c${i}`, 'pw:api', `Wait for selector #s${i}`, i * 100, i * 100 + 50, { error: `TimeoutError: ${i}` }),
  ).flat();
  const d = digestTrace(zipTrace({ test: [runnerOptions, ...caught] }), 'trace.zip');
  assert.equal(d.caughtErrors.length, 10);
  assert.equal(d.caughtErrors.at(-1)?.message, 'TimeoutError: 11');
  assert.equal(d.omitted?.caughtErrors, 2);
});

test('без test.trace статус неизвестен, а не passed', () => {
  const d = digestTrace(zipTrace({ context: [] }), 'trace.zip');
  assert.equal(d.test.status, 'unknown');
});

test('сортировка не зависит от локали: порядок по кодам символов', () => {
  const d = digestTrace(
    zipTrace({
      test: [
        runnerOptions,
        ...step('a', 'pw:api', 'Wait ä', 0, 10, { error: 'TimeoutError: ä' }),
        ...step('b', 'pw:api', 'Wait z', 0, 10, { error: 'TimeoutError: z' }),
      ],
    }),
    'trace.zip',
  );
  assert.deepEqual(
    d.caughtErrors.map((e) => e.message),
    ['TimeoutError: z', 'TimeoutError: ä'],
  );
});

test('сводка: трейсы без раннера считаются unknown, а не passed', async () => {
  const { renderIndex } = await import('../src/render-index.ts');
  const d = digestTrace(zipTrace({ context: [] }), 'trace.zip');
  assert.match(renderIndex([{ name: 'a', digest: d }], 'json'), /1 traces: 0 failed, 0 passed, 1 unknown/);
});
