import { test } from 'node:test';
import assert from 'node:assert/strict';
import { existsSync, readdirSync, readFileSync } from 'node:fs';
import path from 'node:path';
import { digestTrace } from '../src/digest.ts';
import { renderMarkdown } from '../src/render-md.ts';

// Реальные трейсы лежат локально в traces/ и не коммитятся (данные проекта)
const DIR = path.join(import.meta.dirname, '..', 'traces');
const zips = existsSync(DIR) ? readdirSync(DIR).filter((n) => n.endsWith('.zip')).sort() : [];

test('реальные трейсы: детерминированно, компактно, без бинарных данных', { skip: !zips.length && 'нет traces/*.zip' }, () => {
  for (const name of zips) {
    const zip = readFileSync(path.join(DIR, name));
    const first = renderMarkdown(digestTrace(zip, name));
    const second = renderMarkdown(digestTrace(zip, name));
    assert.equal(first, second, `${name}: вывод отличается между запусками`);
    assert.ok(!/[\u0000-\u0008\u000e-\u001f]/.test(first), `${name}: управляющие символы в выводе`);
    const size = Buffer.byteLength(first, 'utf8');
    assert.ok(size <= 24 * 1024, `${name}: отчёт больше 24 КБ (${size} байт)`);

    const digest = digestTrace(zip, name);
    for (const error of digest.errors) {
      assert.ok(error.atMs !== undefined, `${name}: не найдено время ошибки`);
      assert.ok(error.stack.every((frame) => !/^[A-Za-z]:\//.test(frame)), `${name}: абсолютный путь в стеке`);
    }
  }
});
