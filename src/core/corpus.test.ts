/**
 * Real-world C# corpus benchmark & fuzzing harness (skipped unless `CORPUS` is set).
 *
 * Usage:
 *   CORPUS=/path/to/repo CORPUS_REPORT=/path/to/report.json npx vitest run src/core/corpus.test.ts
 */
import { readdirSync, readFileSync, writeFileSync } from 'node:fs';
import { join, relative } from 'node:path';
import { performance } from 'node:perf_hooks';
import { describe, expect, it } from 'vitest';
import { checkDoc } from './checks';
import { compileErrors } from './compile';
import { definesForTfm } from './csproj';
import { Index } from './index';
import { openDoc, Service, type Doc } from './service';

const CORPUS = process.env.CORPUS;
const CORPUS_REPORT = process.env.CORPUS_REPORT;
const MAX_SIZE = 1_000_000;

const SKIP_DIRS = new Set(['.git', 'bin', 'obj', 'node_modules', '.vs', 'TestResults', 'packages']);

function walkCs(dir: string, out: string[] = []): string[] {
  for (const entry of readdirSync(dir, { withFileTypes: true })) {
    if (entry.isDirectory()) {
      if (!SKIP_DIRS.has(entry.name)) walkCs(join(dir, entry.name), out);
    } else if (entry.isFile() && entry.name.endsWith('.cs')) {
      out.push(join(dir, entry.name));
    }
  }
  return out;
}

function percentile(sorted: number[], p: number): number {
  if (sorted.length === 0) return 0;
  const idx = Math.min(sorted.length - 1, Math.floor((p / 100) * sorted.length));
  return Number(sorted[idx].toFixed(3));
}

function statsOf(values: number[]): { p50: number; p95: number; p99: number; max: number } {
  const sorted = [...values].sort((a, b) => a - b);
  return {
    p50: percentile(sorted, 50),
    p95: percentile(sorted, 95),
    p99: percentile(sorted, 99),
    max: sorted.length ? Number(sorted[sorted.length - 1].toFixed(3)) : 0,
  };
}

describe.skipIf(!CORPUS)('OpenCSharp Corpus Harness', () => {
  it('parses, indexes, checks, hovers, and completes without crashes', () => {
    const root = CORPUS!;
    const index = new Index();
    const service = new Service(index);

    const stubsDir = join(__dirname, '..', '..', 'stubs');
    for (const file of readdirSync(stubsDir).filter((f) => f.endsWith('.cs'))) {
      const src = readFileSync(join(stubsDir, file), 'utf8');
      index.set(openDoc(`file:///stubs/${file}`, src, true).info);
    }

    const files = walkCs(root);
    const docs: Doc[] = [];
    const parseTimes: number[] = [];
    const checkTimes: number[] = [];
    const hoverTimes: number[] = [];
    const completeTimes: number[] = [];
    const syntaxSamples: { file: string; message: string; start: number }[] = [];
    const problemCounts: Record<string, number> = {};
    const crashes: { file: string; phase: string; error: string }[] = [];
    let totalBytes = 0;

    const defines = definesForTfm('net9.0');
    const indexStart = performance.now();
    for (const full of files) {
      const buf = readFileSync(full);
      if (buf.byteLength > MAX_SIZE) continue;
      totalBytes += buf.byteLength;
      const rel = relative(root, full).replace(/\\/g, '/');
      const src = buf.toString('utf8');
      const t0 = performance.now();
      try {
        const doc = openDoc(`file:///${rel}`, src, false, defines);
        parseTimes.push(performance.now() - t0);
        index.set(doc.info);
        docs.push(doc);
        if (doc.errors.length > 0 && syntaxSamples.length < 30) {
          syntaxSamples.push({ file: rel, message: doc.errors[0].message, start: doc.errors[0].start });
        }
      } catch (e) {
        crashes.push({ file: rel, phase: 'parse', error: String(e) });
      }
    }
    const indexMs = Number((performance.now() - indexStart).toFixed(1));
    const heapMb = Number((process.memoryUsage().heapUsed / (1024 * 1024)).toFixed(1));

    let filesWithSyntaxErrors = 0;
    for (const doc of docs) {
      if (doc.errors.length > 0) {
        filesWithSyntaxErrors++;
        continue;
      }
      const t0 = performance.now();
      try {
        compileErrors(doc.ast);
        const probs = checkDoc(doc, service, { problems: true });
        checkTimes.push(performance.now() - t0);
        for (const p of probs) {
          problemCounts[p.code] = (problemCounts[p.code] ?? 0) + 1;
        }
      } catch (e) {
        crashes.push({ file: doc.uri, phase: 'check', error: String(e) });
      }
    }

    const step = Math.max(1, Math.floor(docs.length / 80));
    for (let i = 0; i < docs.length; i += step) {
      const doc = docs[i];
      let sampled = 0;
      for (const tok of doc.tokens) {
        if (tok.kind !== 'ident') continue;
        if (sampled >= 20) break;
        sampled++;
        try {
          const th = performance.now();
          service.hover(doc, tok.start);
          hoverTimes.push(performance.now() - th);

          const tc = performance.now();
          service.complete(doc, tok.end);
          completeTimes.push(performance.now() - tc);
        } catch (e) {
          crashes.push({ file: doc.uri, phase: 'interactive', error: String(e) });
        }
      }
    }

    const report = {
      corpus: root,
      files: docs.length,
      sizeMB: Number((totalBytes / (1024 * 1024)).toFixed(2)),
      symbols: index.symbolCount,
      indexMs,
      heapMb,
      filesWithSyntaxErrors,
      parse: statsOf(parseTimes),
      check: statsOf(checkTimes),
      hover: statsOf(hoverTimes),
      complete: statsOf(completeTimes),
      problemCounts,
      syntaxSamples,
      crashes,
    };

    if (CORPUS_REPORT) {
      writeFileSync(CORPUS_REPORT, `${JSON.stringify(report, null, 2)}\n`);
    }
    console.log(JSON.stringify({
      files: report.files,
      sizeMB: report.sizeMB,
      symbols: report.symbols,
      indexMs: report.indexMs,
      heapMb: report.heapMb,
      syntaxErrFiles: report.filesWithSyntaxErrors,
      parseP99: report.parse.p99,
      checkP99: report.check.p99,
      hoverP99: report.hover.p99,
      completeP99: report.complete.p99,
      crashes: report.crashes.length,
    }));

    expect(crashes).toEqual([]);
  }, 300_000);
});
