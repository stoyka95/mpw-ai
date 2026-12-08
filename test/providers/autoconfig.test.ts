import { readFileSync } from 'node:fs';
import path from 'node:path';
import { describe, expect, it, vi } from 'vitest';
import { autoconfigUrls, fetchAutoconfig, parseAutoconfigXml } from '../../src/providers/autoconfig.js';

const fixture = readFileSync(
  path.join(import.meta.dirname, '..', 'fixtures', 'providers', 'config-v1.1.xml'),
  'utf8',
);
const EMAIL = 'user@example.test';

function xmlWith(servers: string): string {
  return `<?xml version="1.0"?><clientConfig version="1.1"><emailProvider id="x">${servers}</emailProvider></clientConfig>`;
}

describe('parseAutoconfigXml', () => {
  it('prefers implicit-TLS IMAP over plain, picks SMTP STARTTLS, ignores POP3, substitutes placeholders', () => {
    expect(parseAutoconfigXml(fixture, EMAIL)).toEqual({
      imap: { host: 'imap.example.test', port: 993, security: 'tls' },
      smtp: { host: 'smtp.example.test', port: 587, security: 'starttls' },
      username: EMAIL,
    });
  });

  it('substitutes %EMAILLOCALPART% in hostname and username', () => {
    const xml =
      xmlWith(`<incomingServer type="imap"><hostname>%EMAILLOCALPART%.mx.%EMAILDOMAIN%</hostname><port>993</port>
      <socketType>SSL</socketType><username>%EMAILLOCALPART%</username></incomingServer>`);
    expect(parseAutoconfigXml(xml, 'jane@example.test')).toEqual({
      imap: { host: 'jane.mx.example.test', port: 993, security: 'tls' },
      username: 'jane',
    });
  });

  it('falls back to STARTTLS when there is no implicit-TLS server', () => {
    const xml = xmlWith(`<incomingServer type="imap"><hostname>imap.example.test</hostname><port>143</port>
      <socketType>STARTTLS</socketType></incomingServer>`);
    expect(parseAutoconfigXml(xml, EMAIL)?.imap).toEqual({
      host: 'imap.example.test',
      port: 143,
      security: 'starttls',
    });
  });

  it('ignores plain-only servers and returns null when nothing is usable', () => {
    const xml = xmlWith(`<incomingServer type="imap"><hostname>imap.example.test</hostname><port>143</port>
      <socketType>plain</socketType></incomingServer>
      <outgoingServer type="smtp"><hostname>smtp.example.test</hostname><port>25</port><socketType>plain</socketType></outgoingServer>`);
    expect(parseAutoconfigXml(xml, EMAIL)).toBeNull();
  });

  it('returns only the part that exists', () => {
    const xml = xmlWith(`<outgoingServer type="smtp"><hostname>smtp.example.test</hostname><port>465</port>
      <socketType>SSL</socketType></outgoingServer>`);
    expect(parseAutoconfigXml(xml, EMAIL)).toEqual({
      smtp: { host: 'smtp.example.test', port: 465, security: 'tls' },
    });
  });

  it('rejects bad ports and hostnames', () => {
    const bad = (host: string, port: string): string =>
      xmlWith(
        `<incomingServer type="imap"><hostname>${host}</hostname><port>${port}</port><socketType>SSL</socketType></incomingServer>`,
      );
    expect(parseAutoconfigXml(bad('imap.example.test', '0'), EMAIL)).toBeNull();
    expect(parseAutoconfigXml(bad('imap.example.test', '99999'), EMAIL)).toBeNull();
    expect(parseAutoconfigXml(bad('imap.example.test', 'abc'), EMAIL)).toBeNull();
    expect(parseAutoconfigXml(bad('bad host/evil', '993'), EMAIL)).toBeNull();
    expect(parseAutoconfigXml(bad('', '993'), EMAIL)).toBeNull();
  });

  it('returns null for non-autoconfig, empty or malformed input', () => {
    expect(parseAutoconfigXml('', EMAIL)).toBeNull();
    expect(parseAutoconfigXml('not xml at all', EMAIL)).toBeNull();
    expect(parseAutoconfigXml('<html><body>404</body></html>', EMAIL)).toBeNull();
    expect(parseAutoconfigXml('<clientConfig></clientConfig>', EMAIL)).toBeNull();
    expect(parseAutoconfigXml('<clientConfig><emailProvider id="x"/></clientConfig>', EMAIL)).toBeNull();
  });

  it('does not resolve external entities or expand entity bombs', () => {
    const xml = `<?xml version="1.0"?><!DOCTYPE clientConfig [<!ENTITY xxe SYSTEM "file:///etc/hostname">]>
      <clientConfig><emailProvider id="x"><incomingServer type="imap"><hostname>&xxe;</hostname><port>993</port>
      <socketType>SSL</socketType></incomingServer></emailProvider></clientConfig>`;
    const started = Date.now();
    const r = parseAutoconfigXml(xml, EMAIL);
    expect(Date.now() - started).toBeLessThan(2000);
    expect(JSON.stringify(r)).not.toMatch(/root|localhost\.localdomain/);
  });
});

function ok(body: string, init: ResponseInit = {}): Response {
  return new Response(body, { status: 200, ...init });
}

describe('autoconfigUrls', () => {
  it('lists the three locations of plan 5.1 step 4 in order', () => {
    expect(autoconfigUrls('example.test')).toEqual([
      'https://autoconfig.example.test/mail/config-v1.1.xml',
      'https://example.test/.well-known/autoconfig/mail/config-v1.1.xml',
      'https://autoconfig.thunderbird.net/v1.1/example.test',
    ]);
  });
});

describe('fetchAutoconfig', () => {
  it('returns the first location that works, with its URL; later URLs are not requested', async () => {
    const urls: string[] = [];
    const fetchFn = vi.fn(async (input: string | URL | Request) => {
      urls.push(String(input));
      return urls.length === 1 ? new Response('nope', { status: 404 }) : ok(fixture);
    });
    const r = await fetchAutoconfig('Example.test', EMAIL, fetchFn as unknown as typeof fetch);
    expect(r?.url).toBe('https://example.test/.well-known/autoconfig/mail/config-v1.1.xml');
    expect(r?.result.imap?.host).toBe('imap.example.test');
    expect(urls).toHaveLength(2);
  });

  it('walks all three URLs in order and returns null when none works', async () => {
    const urls: string[] = [];
    const fetchFn = async (input: string | URL | Request): Promise<Response> => {
      urls.push(String(input));
      if (urls.length === 1) throw new Error('ECONNREFUSED');
      if (urls.length === 2) return ok('<html>not a config</html>');
      return new Response('x', { status: 500 });
    };
    expect(await fetchAutoconfig('example.test', EMAIL, fetchFn as unknown as typeof fetch)).toBeNull();
    expect(urls).toEqual(autoconfigUrls('example.test'));
  });

  it('uses manual redirects, an abort signal and never sends the e-mail address', async () => {
    const calls: { url: string; init?: RequestInit }[] = [];
    const fetchFn = async (input: string | URL | Request, init?: RequestInit): Promise<Response> => {
      calls.push({ url: String(input), ...(init ? { init } : {}) });
      return ok(fixture);
    };
    await fetchAutoconfig('example.test', EMAIL, fetchFn as unknown as typeof fetch);
    expect(calls[0]?.init?.redirect).toBe('manual');
    expect(calls[0]?.init?.signal).toBeInstanceOf(AbortSignal);
    expect(calls[0]?.url).not.toContain('user');
  });

  it('follows an https redirect', async () => {
    const seen: string[] = [];
    const fetchFn = async (input: string | URL | Request): Promise<Response> => {
      seen.push(String(input));
      if (seen.length === 1)
        return new Response(null, { status: 302, headers: { location: '/moved/config.xml' } });
      return ok(fixture);
    };
    const r = await fetchAutoconfig('example.test', EMAIL, fetchFn as unknown as typeof fetch);
    expect(r?.url).toBe('https://autoconfig.example.test/mail/config-v1.1.xml');
    expect(seen[1]).toBe('https://autoconfig.example.test/moved/config.xml');
  });

  it('rejects a redirect to a non-https URL (and never requests it)', async () => {
    const seen: string[] = [];
    const fetchFn = async (input: string | URL | Request): Promise<Response> => {
      seen.push(String(input));
      return new Response(null, {
        status: 301,
        headers: { location: 'http://evil.example.test/config.xml' },
      });
    };
    expect(await fetchAutoconfig('example.test', EMAIL, fetchFn as unknown as typeof fetch)).toBeNull();
    expect(seen.some((u) => u.startsWith('http://'))).toBe(false);
    expect(seen).toHaveLength(3); // each of the three https locations tried once
  });

  it('gives up on a redirect loop and on a redirect without Location', async () => {
    let n = 0;
    const loop = async (): Promise<Response> => {
      n++;
      return new Response(null, { status: 302, headers: { location: 'https://example.test/again' } });
    };
    expect(await fetchAutoconfig('example.test', EMAIL, loop as unknown as typeof fetch)).toBeNull();
    expect(n).toBeLessThanOrEqual(3 * 4);
    const noLoc = async (): Promise<Response> => new Response(null, { status: 302 });
    expect(await fetchAutoconfig('example.test', EMAIL, noLoc as unknown as typeof fetch)).toBeNull();
  });

  it('rejects a body larger than 256 KB (declared and streamed)', async () => {
    const big = fixture + ' '.repeat(260 * 1024);
    const declared = async (): Promise<Response> =>
      ok(fixture, { headers: { 'content-length': String(big.length) } });
    expect(await fetchAutoconfig('example.test', EMAIL, declared as unknown as typeof fetch)).toBeNull();
    const streamed = async (): Promise<Response> => ok(big);
    expect(await fetchAutoconfig('example.test', EMAIL, streamed as unknown as typeof fetch)).toBeNull();
  });

  it('accepts a body just under the cap', async () => {
    const body = fixture.replace('</clientConfig>', `<!--${'a'.repeat(200 * 1024)}--></clientConfig>`);
    const r = await fetchAutoconfig('example.test', EMAIL, (async () => ok(body)) as unknown as typeof fetch);
    expect(r?.result.imap?.port).toBe(993);
  });

  it('refuses malformed domains without any request', async () => {
    const fetchFn = vi.fn();
    for (const d of ['', 'localhost', 'a b.test', 'evil.test/../x', 'x.test:8080', 'a@b.test']) {
      expect(await fetchAutoconfig(d, EMAIL, fetchFn as unknown as typeof fetch)).toBeNull();
    }
    expect(fetchFn).not.toHaveBeenCalled();
  });
});

describe('parseAutoconfigXml: ports and literal hosts (M4)', () => {
  const server = (kind: 'imap' | 'smtp', host: string, port: string): string =>
    `<${kind === 'imap' ? 'incomingServer' : 'outgoingServer'} type="${kind}"><hostname>${host}</hostname><port>${port}</port><socketType>SSL</socketType></${kind === 'imap' ? 'incomingServer' : 'outgoingServer'}>`;

  it.each([
    ['imap', '993'],
    ['imap', '143'],
    ['smtp', '465'],
    ['smtp', '587'],
    ['smtp', '25'],
  ] as const)('accepts %s on port %s', (kind, port) => {
    const r = parseAutoconfigXml(xmlWith(server(kind, 'mail.example.test', port)), EMAIL);
    expect(r?.[kind]?.port).toBe(Number(port));
  });

  it.each([
    ['imap', '22'],
    ['imap', '6379'],
    ['imap', '8080'],
    ['imap', '587'],
    ['smtp', '993'],
    ['smtp', '3306'],
    ['smtp', '1'],
  ] as const)('rejects %s on port %s', (kind, port) => {
    expect(parseAutoconfigXml(xmlWith(server(kind, 'mail.example.test', port)), EMAIL)).toBeNull();
  });

  it.each(['127.0.0.1', '10.0.0.1', '169.254.169.254', '2130706433', '0x7f.1', '127.1'])(
    'rejects the literal/numeric host %s',
    (host) => {
      expect(parseAutoconfigXml(xmlWith(server('imap', host, '993')), EMAIL)).toBeNull();
    },
  );
});
