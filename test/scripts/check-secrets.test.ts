import { describe, expect, it } from 'vitest';
// @ts-expect-error check-secrets.mjs is plain JS without a declaration file
import { scanText as scanTextUntyped } from '../../scripts/check-secrets.mjs';

interface Finding {
  file: string;
  line: number;
  rule: string;
}

const scanText = scanTextUntyped as (text: string, file: string) => Finding[];

// Fake secrets are assembled from fragments so this file does not contain literal matches.
const PRIVATE_KEY_HEADER = '-----BEGIN ' + 'RSA ' + 'PRIVATE KEY-----';
const AWS_EXAMPLE = 'AKIA' + 'ABCDEFGHIJKLMNOP';

function rulesOf(text: string): string[] {
  return scanText(text, 'sample.ts').map((finding: Finding) => finding.rule);
}

describe('check-secrets scanText', () => {
  it('detects a private key header', () => {
    expect(rulesOf(`const key = \`${PRIVATE_KEY_HEADER}\`;`)).toEqual(['private-key']);
  });

  it('detects a hard-coded password assignment', () => {
    expect(rulesOf('const config = { password: "hunter2' + 'hunter2" };')).toEqual(['generic-password']);
  });

  it('allows the not-a-real-password test literal', () => {
    expect(rulesOf('const config = { password: "not-a-real-password" };')).toEqual([]);
  });

  it('detects an AWS access key id', () => {
    expect(rulesOf(`const id = "${AWS_EXAMPLE}";`)).toEqual(['aws-access-key']);
  });

  it('reports the file and line number of each finding', () => {
    const findings = scanText(`ok\nconst id = "${AWS_EXAMPLE}";\n`, 'src/a.ts');
    expect(findings).toEqual([{ file: 'src/a.ts', line: 2, rule: 'aws-access-key' }]);
  });

  it('ignores placeholder and templated values', () => {
    expect(rulesOf('MPW_PASSWORD=${MPW_PASSWORD}')).toEqual([]);
    expect(rulesOf('MPW_PASSWORD=<your-password>')).toEqual([]);
    expect(rulesOf('password: "***secret***"')).toEqual([]);
    expect(rulesOf('password: "changeme-not-real"')).toEqual([]);
  });

  it('detects a real-looking MPW_PASSWORD value', () => {
    expect(rulesOf('MPW_PASSWORD=' + 'hunter2hunter2')).toEqual(['mpw-password']);
  });

  it('honours the check-secrets:allow line marker', () => {
    expect(rulesOf(`const id = "${AWS_EXAMPLE}"; // check-secrets:allow`)).toEqual([]);
  });

  it('keeps normal code clean', () => {
    const code = [
      'export function add(a: number, b: number): number {',
      '  return a + b;',
      '}',
      'const label = "password reset form";',
    ].join('\n');
    expect(rulesOf(code)).toEqual([]);
  });
});
