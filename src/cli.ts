#!/usr/bin/env node
import { mkdir, readdir, readFile, stat, writeFile } from 'node:fs/promises';
import path from 'node:path';
import { parseArgs } from 'node:util';
import { digestTrace } from './digest.ts';
import { renderMarkdown } from './render-md.ts';

const USAGE = `Usage: node src/cli.ts <trace.zip | dir>... [--out trace-digests] [--stdout]

  Turns Playwright trace.zip files into compact digests for LLM agents:
  <out>/<name>.md (for reading) and <name>.json (for tools).
  --stdout  print Markdown to stdout instead of writing files`;

const { values, positionals } = parseArgs({
  allowPositionals: true,
  options: {
    out: { type: 'string', default: 'trace-digests' },
    stdout: { type: 'boolean', default: false },
    help: { type: 'boolean', short: 'h', default: false },
  },
});

if (values.help || !positionals.length) {
  console.log(USAGE);
  process.exit(positionals.length ? 0 : 1);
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
    const markdown = renderMarkdown(digest);
    if (values.stdout) {
      process.stdout.write(markdown);
      continue;
    }
    await mkdir(values.out, { recursive: true });
    await writeFile(path.join(values.out, `${name}.md`), markdown);
    await writeFile(path.join(values.out, `${name}.json`), `${JSON.stringify(digest, null, 2)}\n`);
    // Оценка токенов грубая: ~4 символа на токен
    const tokens = Math.round(markdown.length / 4);
    console.log(`${file} → ${path.join(values.out, name)}.md  ${digest.test.status}, ${digest.errors.length} error(s), ~${tokens} tokens`);
  } catch (error) {
    failed++;
    console.error(`${file}: ${error instanceof Error ? error.message : error}`);
  }
}
process.exit(failed ? 1 : 0);
