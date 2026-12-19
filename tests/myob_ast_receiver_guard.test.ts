import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';

const ROOT = path.resolve(import.meta.dirname, '..');

function collectTsFiles(dirs: string[]): string[] {
  const files: string[] = [];
  const walk = (dir: string) => {
    if (!fs.existsSync(dir)) return;
    for (const entry of fs.readdirSync(dir, { withFileTypes: true })) {
      const full = path.join(dir, entry.name);
      if (entry.isDirectory()) {
        if (entry.name === 'node_modules' || entry.name === 'dist') continue;
        walk(full);
      } else if (/\.(ts|tsx)$/.test(entry.name) && !/\.test\.(ts|tsx)$/.test(entry.name)) {
        files.push(full);
      }
    }
  };
  for (const d of dirs) walk(path.join(ROOT, d));
  return files;
}

function stripCommentsAndStrings(src: string): string {
  return src
    .replace(/\/\*[\s\S]*?\*\//g, (m) => m.replace(/[^\n]/g, ' '))
    .replace(/\/\/[^\n]*/g, '')
    .replace(/(['"`])(?:\\.|(?!\1)[^\\\n])*\1/g, (m) => m[0] + m[m.length - 1]);
}

function stripCommentsOnly(src: string): string {
  return src
    .replace(/\/\*[\s\S]*?\*\//g, (m) => m.replace(/[^\n]/g, ' '))
    .replace(/\/\/[^\n]*/g, '');
}

test('AST guard: no this.fetcher()/this.fetch() or unguarded stored .fetcher/.fetch property calls in backend/ and src/', () => {
  const files = collectTsFiles(['backend', 'src']);
  const violations: string[] = [];

  for (const file of files) {
    const cleaned = stripCommentsAndStrings(fs.readFileSync(file, 'utf8'));
    const lines = cleaned.split('\n');
    for (let i = 0; i < lines.length; i++) {
      const line = lines[i];
      if (/\bthis\.(?:fetcher|fetch)\s*\(/.test(line)) {
        violations.push(`${path.relative(ROOT, file)}:${i + 1} this.fetcher/this.fetch(...)`);
      } else if (/\.\s*fetcher\s*\(/.test(line) && !/\b(?:ASSETS|UPSTREAM)\.fetcher\s*\(/.test(line)) {
        violations.push(`${path.relative(ROOT, file)}:${i + 1} <obj>.fetcher(...)`);
      }
    }
  }

  assert.deepEqual(violations, [], `Found receiver-sensitive fetch/fetcher calls:\n${violations.join('\n')}`);
});

test('AST guard: zero redirect: "error" properties across backend/, src/, and contracts/', () => {
  const files = collectTsFiles(['backend', 'src', 'contracts']);
  const violations: string[] = [];

  for (const file of files) {
    const cleaned = stripCommentsOnly(fs.readFileSync(file, 'utf8'));
    const lines = cleaned.split('\n');
    for (let i = 0; i < lines.length; i++) {
      if (/['"]?redirect['"]?\s*:\s*['"]error['"]/.test(lines[i])) {
        violations.push(`${path.relative(ROOT, file)}:${i + 1} redirect: 'error'`);
      }
    }
  }

  assert.deepEqual(violations, [], `Found forbidden redirect: 'error':\n${violations.join('\n')}`);
});
