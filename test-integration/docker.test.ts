import { spawnSync } from 'node:child_process';
import { describe, expect, it } from 'vitest';

const dockerAvailable = spawnSync('docker', ['info'], { stdio: 'ignore' }).status === 0;

describe.skipIf(!dockerAvailable)('integration (requires Docker)', () => {
  it('placeholder: Docker is available', () => {
    expect(dockerAvailable).toBe(true);
  });
});
