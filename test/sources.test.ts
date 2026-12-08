import { test } from 'node:test';
import assert from 'node:assert/strict';
import { execFileSync, spawnSync } from 'node:child_process';
import { mkdirSync, mkdtempSync, readdirSync, readFileSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { strToU8, unzipSync, zipSync } from 'fflate';
import { digestTrace } from '../src/digest.ts';
import { dirSource } from '../src/read-trace.ts';
import { renderMarkdown } from '../src/render-md.ts';
import { buildTrace } from './fixture.ts';

const PROJECT = path.join(import.meta.dirname, '..');

const cli = (args: string[], cwd = PROJECT) =>
  spawnSync('node', [path.join(PROJECT, 'src/cli.ts'), ...args], { cwd, encoding: 'utf8' });

// Раскладывает архив в папку так же, как это делает распаковщик
function unzipTo(zip: Uint8Array, dir: string): void {
  for (const [name, data] of Object.entries(unzipSync(zip))) {
    mkdirSync(path.dirname(path.join(dir, name)), { recursive: true });
    writeFileSync(path.join(dir, name), data);
  }
}

test('распакованный трейс в папке разбирается так же, как zip', () => {
  const zip = buildTrace();
  const dir = mkdtempSync(path.join(tmpdir(), 'ai-ready-pw-trace-'));
  unzipTo(zip, dir);

  const fromZip = digestTrace(zip, 'trace.zip');
  const fromDir = digestTrace(dirSource(dir), 'trace');
  // Отличается только описание источника: имя и хеш
  assert.deepEqual({ ...fromDir, source: null }, { ...fromZip, source: null });
  assert.equal(fromDir.source.file, 'trace');
  assert.match(fromDir.source.sha256, /^[0-9a-f]{64}$/);
  // Для папки хеш тоже детерминирован
  assert.equal(digestTrace(dirSource(dir), 'trace').source.sha256, fromDir.source.sha256);
  assert.ok(renderMarkdown(fromDir).includes('# Trace facts'));
});

test('CLI находит трейсы во вложенных папках артефактов и пропускает посторонние zip', () => {
  const root = mkdtempSync(path.join(tmpdir(), 'ai-ready-pw-trace-artifacts-'));
  const put = (rel: string, data: Uint8Array) => {
    mkdirSync(path.dirname(path.join(root, rel)), { recursive: true });
    writeFileSync(path.join(root, rel), data);
  };
  const trace = buildTrace();
  // Как в выгрузке CI: HTML-отчёт с трейсами в data/, Trace Viewer в trace/, посторонний архив
  put('html-report/data/3fdfb152.zip', trace);
  put('html-report/trace/index.html', strToU8('<html>trace viewer</html>'));
  put('build-logs.zip', zipSync({ 'readme.txt': strToU8('not a trace') }));
  // test-results: у всех трейсов одинаковое имя trace.zip
  put('test-results/login-chromium/trace.zip', trace);
  put('test-results/login-chromium-retry1/trace.zip', trace);
  unzipTo(trace, path.join(root, 'unzipped-trace'));

  const out = path.join(root, 'out');
  const run = cli([root, '--out', out]);
  assert.equal(run.status, 0, run.stderr);

  // По умолчанию: JSON на каждый трейс и одна сводка index.md на прогон
  assert.deepEqual(readdirSync(out).sort(), [
    '3fdfb152.json',
    'index.md',
    'login-chromium-retry1.json',
    'login-chromium.json',
    'unzipped-trace.json',
  ]);
  assert.match(run.stderr, /build-logs\.zip: skipped, not a Playwright trace/);
  assert.ok(JSON.parse(readFileSync(path.join(out, 'unzipped-trace.json'), 'utf8')).errorContext);

  // Сводка прогона: все трейсы и группы тестов с одинаковой первой ошибкой в одном месте кода
  const index = readFileSync(path.join(out, 'index.md'), 'utf8');
  assert.match(index, /4 traces: 4 failed, 0 passed/);
  assert.match(index, /## Same first error in several traces/);
  assert.match(index, /4 traces .*login\.page\.ts:3/);
  assert.match(index, /\[3fdfb152\.json\]\(<3fdfb152\.json>\)/);

  // --format md: Markdown на каждый трейс вместо JSON, сводка ссылается на .md
  const outMd = path.join(root, 'out-md');
  execFileSync('node', ['src/cli.ts', root, '--out', outMd, '--format', 'md'], { cwd: PROJECT });
  assert.equal(readdirSync(outMd).filter((n) => n.endsWith('.json')).length, 0);
  assert.ok(readFileSync(path.join(outMd, 'unzipped-trace.md'), 'utf8').includes('# Trace facts'));
  assert.match(readFileSync(path.join(outMd, 'index.md'), 'utf8'), /\[3fdfb152\.md\]\(<3fdfb152\.md>\)/);
});

test('CLI: trace.zip из текущей папки получает имя папки, а не «..»', () => {
  const dir = mkdtempSync(path.join(tmpdir(), 'ai-ready-pw-trace-cwd-'));
  writeFileSync(path.join(dir, 'trace.zip'), buildTrace());
  const r = cli(['trace.zip', '--out', 'out'], dir);
  assert.equal(r.status, 0, r.stderr);
  assert.deepEqual(readdirSync(path.join(dir, 'out')).sort(), ['index.md', `${path.basename(dir)}.json`].sort());
});

test('CLI: битый zip среди артефактов пропускается, несуществующий путь — короткая ошибка', () => {
  const root = mkdtempSync(path.join(tmpdir(), 'ai-ready-pw-trace-broken-'));
  writeFileSync(path.join(root, 'ok.zip'), buildTrace());
  // Сигнатура конца архива указывает за пределы файла
  writeFileSync(path.join(root, 'broken.zip'), Buffer.from([0x50, 0x4b, 0x05, 0x06, ...new Array(18).fill(0xff)]));
  const r = cli([root, '--out', path.join(root, 'out')]);
  assert.equal(r.status, 0, r.stderr);
  assert.match(r.stderr, /broken\.zip: skipped/);
  assert.ok(readdirSync(path.join(root, 'out')).includes('ok.json'));

  const missing = cli([path.join(root, 'nope.zip')]);
  assert.equal(missing.status, 1);
  assert.match(missing.stderr, /nope\.zip: not found/);
  assert.doesNotMatch(missing.stderr, /\n\s+at /); // без стека
});

test('CLI: --stdout выдаёт только отчёт в выбранном формате, служебные строки — в stderr', () => {
  const root = mkdtempSync(path.join(tmpdir(), 'ai-ready-pw-trace-stdout-'));
  writeFileSync(path.join(root, 'a.zip'), buildTrace());
  writeFileSync(path.join(root, 'junk.zip'), zipSync({ 'readme.txt': strToU8('x') }));
  const json = cli([root, '--stdout']);
  assert.equal(json.status, 0, json.stderr);
  assert.ok(JSON.parse(json.stdout).errorContext);
  assert.match(json.stderr, /junk\.zip: skipped/);
  assert.ok(cli([root, '--stdout', '--format', 'md']).stdout.startsWith('# Instructions'));
});

test('CLI: --help завершается с кодом 0, запуск без аргументов — с кодом 1', () => {
  assert.equal(cli(['--help']).status, 0);
  assert.equal(cli([]).status, 1);
});

test('CLI: имена отчётов уникальны без учёта регистра, ссылки с пробелами работают', () => {
  const root = mkdtempSync(path.join(tmpdir(), 'ai-ready-pw-trace-names-'));
  for (const rel of ['A/Login.zip', 'B/login.zip', 'C/my trace.zip']) {
    mkdirSync(path.dirname(path.join(root, rel)), { recursive: true });
    writeFileSync(path.join(root, rel), buildTrace());
  }
  const out = path.join(root, 'out');
  assert.equal(cli([root, '--out', out]).status, 0);
  assert.deepEqual(readdirSync(out).sort(), ['Login.json', 'index.md', 'login-2.json', 'my trace.json']);
  assert.match(readFileSync(path.join(out, 'index.md'), 'utf8'), /\[my trace\.json\]\(<my trace\.json>\)/);
});
