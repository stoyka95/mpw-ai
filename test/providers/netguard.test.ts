import { describe, expect, it } from 'vitest';
import { isPublicAddress, looksLikeIpLiteral } from '../../src/providers/netguard.js';

describe('isPublicAddress', () => {
  it.each([
    '93.184.216.34',
    '8.8.8.8',
    '1.1.1.1',
    '172.15.255.255',
    '172.32.0.1',
    '100.63.255.255',
    '100.128.0.1',
    '2606:4700:4700::1111',
    '2001:4860:4860::8888',
    '::ffff:8.8.8.8',
    '2002:5db8:d822::1',
  ])('%s is public', (ip) => {
    expect(isPublicAddress(ip)).toBe(true);
  });

  it.each([
    '0.0.0.0',
    '0.1.2.3',
    '10.0.0.1',
    '10.255.255.255',
    '100.64.0.1',
    '100.127.255.255',
    '127.0.0.1',
    '127.255.255.254',
    '169.254.0.1',
    '172.16.0.1',
    '172.31.255.255',
    '192.0.0.1',
    '192.0.2.1',
    '192.168.1.1',
    '198.18.0.1',
    '198.51.100.1',
    '203.0.113.1',
    '224.0.0.1',
    '240.0.0.1',
    '255.255.255.255',
    '::',
    '::1',
    'fe80::1',
    'fe80::1%eth0',
    'fc00::1',
    'fd12:3456:789a::1',
    'ff02::1',
    '::ffff:127.0.0.1',
    '::ffff:7f00:1',
    '::ffff:10.1.2.3',
    '::10.0.0.1',
    '64:ff9b::7f00:1',
    '64:ff9b:1::1',
    '2002:7f00:1::1',
    '2001:db8::1',
    '2001::1',
    '[::1]',
    'not-an-ip',
    '999.1.1.1',
    '012.0.0.1',
    '172.032.0.1',
    '1.2.3',
    '',
  ])('%s is not public', (ip) => {
    expect(isPublicAddress(ip)).toBe(false);
  });
});

describe('looksLikeIpLiteral', () => {
  it.each(['127.0.0.1', '::1', '[::1]', '2130706433', '0x7f.1', '127.1', '10.0.0.1.', 'host.0x10', 'a.123'])(
    '%s',
    (host) => {
      expect(looksLikeIpLiteral(host)).toBe(true);
    },
  );
  it.each(['imap.example.test', 'mail.seznam.cz', 'a1.b2.example', 'xn--80ak6aa92e.com'])(
    '%s is a name',
    (host) => {
      expect(looksLikeIpLiteral(host)).toBe(false);
    },
  );
});
