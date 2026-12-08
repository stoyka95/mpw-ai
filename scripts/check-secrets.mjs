#!/usr/bin/env node
// Lightweight secret scanner for the repository (no dependencies).
// Lists tracked + untracked (non-ignored) files via git, falls back to a directory walk,
// and reports `file:line: rule` for likely credentials. Matched secret text is never printed.
// Exits 1 when findings exist, 0 otherwise.

import { execFileSync } from 'node:child_process';
import { existsSync, readFileSync, readdirSync, statSync } from 'node:fs';
import { join, relative, resolve } from 'node:path';
import { pathToFileURL } from 'node:url';

const MAX_FILE_BYTES = 1024 * 1024;
const SKIP_FILES = new Set(['package-lock.json']);
const WALK_SKIP_DIRS = new Set(['node_modules', 'dist', '.git']);

// Placeholder values that are never reported (matched case-insensitively).
const ALLOWED_VALUE_MARKERS = ['not-a-real-password', 'example', 'placeholder', 'changeme-not-real', '***'];
const ALLOW_COMMENT = 'check-secrets:allow';

/** @type {{ rule: string, pattern: RegExp, value?: boolean, group?: number }[]} */
const RULES = [
  { rule: 'private-key', pattern: /-----BEGIN [A-Z0-9 ]*PRIVATE KEY-----/ },
  { rule: 'aws-access-key', pattern: /\bAKIA[0-9A-Z]{16}\b/ },
  { rule: 'github-token', pattern: /\bgh[pousr]_[A-Za-z0-9]{36,}\b/ },
  { rule: 'npm-token', pattern: /\bnpm_[A-Za-z0-9]{36}\b/ },
  { rule: 'slack-token', pattern: /\bxox[baprs]-[A-Za-z0-9-]{10,}/ },
  { rule: 'google-api-key', pattern: /\bAIza[0-9A-Za-z_-]{35}\b/ },
  // Quoted value: captured in group 2, checked against the allowlist.
  { rule: 'generic-password', pattern: /\bpassword\s*[:=]\s*(["'])([^"']{6,})\1/i, value: true, group: 2 },
  // Unquoted or quoted value of the MPW_PASSWORD env var, captured in group 1.
  { rule: 'mpw-password', pattern: /\bMPW_PASSWORD\s*=\s*["']?([^\s"']+)/, value: true, group: 1 },
];

function isAllowedValue(value) {
  const lower = value.toLowerCase();
  if (ALLOWED_VALUE_MARKERS.some((marker) => lower.includes(marker))) return true;
  if (value.startsWith('${')) return true;
  if (/^<[^>]*>$/.test(value)) return true;
  return false;
}

/**
 * Scan text for secret-looking content.
 * @param {string} text
 * @param {string} file
 * @returns {{ file: string, line: number, rule: string }[]}
 */
export function scanText(text, file) {
  const findings = [];
  const lines = text.split(/\r?\n/);
  lines.forEach((line, index) => {
    if (line.includes(ALLOW_COMMENT)) return;
    for (const { rule, pattern, value, group } of RULES) {
      const match = pattern.exec(line);
      if (!match) continue;
      if (value) {
        const captured = match[group];
        if (captured === undefined || isAllowedValue(captured)) continue;
      }
      findings.push({ file, line: index + 1, rule });
    }
  });
  return findings;
}

/** @returns {boolean} true when the buffer looks binary (NUL byte in the first 8 KB). */
function isBinary(buffer) {
  const length = Math.min(buffer.length, 8192);
  for (let i = 0; i < length; i += 1) {
    if (buffer[i] === 0) return true;
  }
  return false;
}

function listFilesFromGit(root) {
  try {
    const output = execFileSync('git', ['ls-files', '--cached', '--others', '--exclude-standard'], {
      cwd: root,
      encoding: 'utf8',
      stdio: ['ignore', 'pipe', 'ignore'],
      maxBuffer: 64 * 1024 * 1024,
    });
    return output
      .split('\n')
      .filter((entry) => entry.length > 0)
      .filter((entry) => existsSync(join(root, entry)));
  } catch {
    return null;
  }
}

function walk(root, dir = root, acc = []) {
  for (const entry of readdirSync(dir, { withFileTypes: true })) {
    if (entry.isDirectory()) {
      if (WALK_SKIP_DIRS.has(entry.name)) continue;
      walk(root, join(dir, entry.name), acc);
    } else if (entry.isFile()) {
      acc.push(relative(root, join(dir, entry.name)));
    }
  }
  return acc;
}

function listFiles(root) {
  return listFilesFromGit(root) ?? walk(root);
}

function main() {
  const root = resolve(process.cwd());
  const findings = [];
  let scanned = 0;

  for (const file of listFiles(root)) {
    const name = file.split(/[\\/]/).pop() ?? file;
    if (SKIP_FILES.has(name)) continue;
    const fullPath = join(root, file);
    const info = statSync(fullPath);
    if (!info.isFile() || info.size > MAX_FILE_BYTES) continue;
    const buffer = readFileSync(fullPath);
    if (isBinary(buffer)) continue;
    scanned += 1;
    findings.push(...scanText(buffer.toString('utf8'), file));
  }

  if (findings.length > 0) {
    for (const finding of findings) {
      console.error(`${finding.file}:${finding.line}: ${finding.rule}`);
    }
    process.exitCode = 1;
    return;
  }
  console.log(`check-secrets: OK (${scanned} files)`);
  process.exitCode = 0;
}

if (process.argv[1] && import.meta.url === pathToFileURL(resolve(process.argv[1])).href) {
  main();
}
