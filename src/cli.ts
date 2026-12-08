#!/usr/bin/env node
import { mkdir, readdir, readFile, stat, writeFile } from 'node:fs/promises';
import path from 'node:path';
import { parseArgs } from 'node:util';
import { digestTrace } from './digest.ts';
import { DEFAULT_BUDGET_BYTES, renderMarkdown } from './render-md.ts';

const USAGE = `Usage: node src/cli.ts <trace.zip | dir>... [--out trace-digests] [--budget-kb 24] [--stdout]

  Turns Playwright trace.zip files into compact reports for LLM agents:
  <out>/<name>.md (for reading) and <name>.json (for tools).
  The report is the trace's own error-context.md plus facts it lacks.
  --budget-kb  size limit of the whole .md report (default ${DEFAULT_BUDGET_BYTES / 1024})
  --stdout     print Markdown to stdout instead of writing files`;

const { values, positionals } = parseArgs({
  allowPositionals: true,
  options: {
    out: { type: 'string', default: 'trace-digests' },
    'budget-kb': { type: 'string', default: String(DEFAULT_BUDGET_BYTES / 1024) },
    stdout: { type: 'boolean', default: false },
    help: { type: 'boolean', short: 'h', default: false },
  },
});

if (values.help || !positionals.length) {
  console.log(USAGE);
  process.exit(positionals.length ? 0 : 1);
}

const budgetBytes = Math.round(Number(values['budget-kb']) * 1024);
if (!Number.isFinite(budgetBytes) || budgetBytes <= 0) {
  console.error(`--budget-kb must be a positive number, got: ${values['budget-kb']}`);
  process.exit(1);
}

// Папки раскрываем в отсортированный список *.zip — порядок вывода стабилен
async function collectZips(inputs: string[]): Promise<string[]> {
  const result: string[] = [];
  for (const input of inputs) {
    if ((await stat(input)).isDirectory()) {
      const names = (await readdir(input)).filter((n) => n.endsWith('.zip')).sort();
      result.push(...names.map((n) => path.join(input, n)));
    } else {
      result.push(input);
    }
  }
  return result;
}

let failed = 0;
for (const file of await collectZips(positionals)) {
  try {
    const name = path.basename(file, '.zip');
    const digest = digestTrace(await readFile(file), path.basename(file));
    const markdown = renderMarkdown(digest, { budgetBytes: budgetBytes });
    if (values.stdout) {
      process.stdout.write(markdown);
      continue;
    }
    await mkdir(values.out, { recursive: true });
    await writeFile(path.join(values.out, `${name}.md`), markdown);
    await writeFile(path.join(values.out, `${name}.json`), `${JSON.stringify(digest, null, 2)}\n`);
    const kb = (Buffer.byteLength(markdown, 'utf8') / 1024).toFixed(1);
    const base = digest.errorContext ? 'error-context + facts' : 'no error-context, full digest';
    console.log(`${file} → ${path.join(values.out, name)}.md  ${digest.test.status}, ${digest.errors.length} error(s), ${kb} KB (${base})`);
  } catch (error) {
    failed++;
    console.error(`${file}: ${error instanceof Error ? error.message : error}`);
  }
}
process.exit(failed ? 1 : 0);
