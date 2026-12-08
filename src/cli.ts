#!/usr/bin/env node
import { mkdir, readFile, writeFile } from 'node:fs/promises';
import path from 'node:path';
import { parseArgs } from 'node:util';
import { digestToJson, digestTrace } from './digest.ts';
import { findTraces } from './find-traces.ts';
import { dirSource } from './read-trace.ts';
import { renderIndex, type IndexEntry } from './render-index.ts';
import { DEFAULT_BUDGET_BYTES, renderMarkdown } from './render-md.ts';

const USAGE = `Usage: ai-ready-pw-trace <trace.zip | trace dir | artifacts dir>... [--out trace-digests] [--format json|md] [--budget-kb 16] [--stdout]

  Turns Playwright traces into compact reports for LLM agents:
  one <out>/<name>.json per trace and index.md for the whole run.
  --format md  write <name>.md per trace instead of JSON
  Accepts trace.zip, an unzipped trace folder, or any folder with artifacts
  (html-report/data, test-results): traces are found at any depth, other zips are skipped.
  The report is the trace's own error-context.md plus facts it lacks.
  --budget-kb  size limit of the facts part in .md; error-context.md is not counted (default ${DEFAULT_BUDGET_BYTES / 1024})
  --stdout     print reports to stdout instead of writing files
`;

const { values, positionals } = parseArgs({
  allowPositionals: true,
  options: {
    out: { type: 'string', default: 'trace-digests' },
    format: { type: 'string', default: 'json' },
    'budget-kb': { type: 'string', default: String(DEFAULT_BUDGET_BYTES / 1024) },
    stdout: { type: 'boolean', default: false },
    help: { type: 'boolean', short: 'h', default: false },
  },
});

if (values.help || !positionals.length) {
  console.log(USAGE);
  process.exit(values.help ? 0 : 1);
}

const budgetBytes = Math.round(Number(values['budget-kb']) * 1024);
if (!Number.isFinite(budgetBytes) || budgetBytes <= 0) {
  console.error(`--budget-kb must be a positive number, got: ${values['budget-kb']}`);
  process.exit(1);
}

const format = values.format;
if (format !== 'json' && format !== 'md') {
  console.error(`--format must be json or md, got: ${format}`);
  process.exit(1);
}

// Служебные сообщения — в stderr: в режиме --stdout в stdout идёт только отчёт
const { traces, skipped, missing } = await findTraces(positionals);
for (const s of skipped) console.error(`${s.path}: skipped, ${s.reason}`);
for (const p of missing) console.error(`${p}: not found`);
if (!traces.length) {
  console.error('No Playwright traces found.');
  process.exit(1);
}

let failed = missing.length;
const entries: IndexEntry[] = [];
for (const trace of traces) {
  try {
    const fileName = path.basename(trace.path);
    const digest =
      trace.kind === 'dir' ? digestTrace(dirSource(trace.path), fileName) : digestTrace(await readFile(trace.path), fileName);
    // Один отчёт на трейс: JSON (по умолчанию) или Markdown
    const report = format === 'json' ? digestToJson(digest) : renderMarkdown(digest, { budgetBytes: budgetBytes });
    if (values.stdout) {
      // JSON в stdout — по объекту на строку, чтобы поток из нескольких трейсов можно было разобрать
      process.stdout.write(format === 'json' ? `${JSON.stringify(digest)}\n` : report);
      continue;
    }
    const reportFile = path.join(values.out, `${trace.name}.${format}`);
    await mkdir(values.out, { recursive: true });
    await writeFile(reportFile, report);
    entries.push({ name: trace.name, digest });
    const kb = (Buffer.byteLength(report, 'utf8') / 1024).toFixed(1);
    const base = digest.errorContext ? 'error-context + facts' : 'no error-context, full digest';
    console.log(`${trace.path} → ${reportFile}  ${digest.test.status}, ${digest.errors.length} error(s), ${kb} KB (${base})`);
  } catch (error) {
    failed++;
    console.error(`${trace.path}: ${error instanceof Error ? error.message : error}`);
  }
}
if (entries.length) {
  await writeFile(path.join(values.out, 'index.md'), renderIndex(entries, format));
  console.log(`${path.join(values.out, 'index.md')}  ${entries.length} trace(s)`);
}
process.exit(failed ? 1 : 0);
