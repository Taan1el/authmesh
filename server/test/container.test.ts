import { describe, expect, it } from 'vitest';
import { readFileSync } from 'node:fs';

const root = new URL('../../', import.meta.url);
const read = (path: string) => readFileSync(new URL(path, root), 'utf8').replace(/\r\n/g, '\n');

describe('container files', () => {
  const dockerfile = read('Dockerfile');

  it('builds in stages and runs production code as a non-root user', () => {
    expect(dockerfile.match(/^FROM /gm)!.length).toBeGreaterThanOrEqual(2);
    expect(dockerfile).toMatch(/^ENV NODE_ENV=production$/m);
    expect(dockerfile).toMatch(/^USER node$/m);
    expect(dockerfile.indexOf('USER node')).toBeLessThan(dockerfile.indexOf('CMD'));
  });

  it('starts node directly in exec form', () => {
    expect(dockerfile).toMatch(/^CMD \["node", "dist\/server\/src\/index\.js"\]$/m);
  });

  it('checks /livez with node, so no curl is needed', () => {
    const healthcheck = dockerfile.match(/^HEALTHCHECK[\s\S]*?\n\s+CMD .*$/m)?.[0] ?? '';
    expect(healthcheck).toContain('/livez');
    expect(healthcheck).toContain('"node"');
    expect(healthcheck).not.toMatch(/curl|wget/);
  });

  it('keeps secrets out of ARG and ENV', () => {
    for (const line of dockerfile.split('\n').filter((l) => /^(ARG|ENV)\b/.test(l))) {
      expect(line, line).not.toMatch(/SECRET|PASSWORD|TOKEN|KEY/i);
    }
  });

  it('leaves dependencies, history, env files and local data out of the build context', () => {
    const ignored = read('.dockerignore').split('\n').map((l) => l.trim());
    for (const entry of ['node_modules', '.git', '.env', '.env.*', 'coverage', '*.sqlite']) expect(ignored, entry).toContain(entry);
  });

  it('checks /livez in Compose and in the CI container job', () => {
    expect(read('docker-compose.yml')).toContain('/livez');
    const ci = read('.github/workflows/ci.yml');
    expect(ci).toContain('/livez');
    expect(ci).toContain('/readyz');
  });
});
