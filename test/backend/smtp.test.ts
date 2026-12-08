import type { SMTPTransportOptions } from 'nodemailer';
import { simpleParser } from 'mailparser';
import { describe, expect, it, vi } from 'vitest';
import {
  buildRfc822,
  normalizeMessageId,
  createSmtpSender,
  envelopeAddress,
  type OutgoingMessage,
  type SmtpTransportLike,
} from '../../src/backend/smtp.js';

const MSG: OutgoingMessage = {
  from: 'Uživatel <user@example.test>',
  to: ['alice@example.test'],
  cc: ['bob@example.test'],
  subject: 'Dotaz na fakturu',
  text: 'Dobrý den,\nposílám dotaz.\n',
};

describe('Message-ID validation', () => {
  it('normalizes and rejects', () => {
    expect(normalizeMessageId('a@b.test')).toBe('<a@b.test>');
    expect(normalizeMessageId('<a@b.test>')).toBe('<a@b.test>');
    for (const bad of [
      '<a@b.test>\r\nBcc: x@y.test',
      'a b@c.test',
      '<a@b.test> <c@d.test>',
      'nodomain',
      '<>',
      'a@b.test\nBcc: x@y.test',
    ])
      expect(normalizeMessageId(bad)).toBeUndefined();
  });

  it('drops invalid In-Reply-To/References and adds brackets', async () => {
    const raw = await buildRfc822({
      ...MSG,
      inReplyTo: '<ok@example.test>\r\nBcc: evil@example.test',
      references: ['bare@example.test', 'x y@example.test', 'Bcc: evil@example.test'],
    });
    const head = raw.toString('utf8').split('\r\n\r\n')[0] ?? '';
    expect(head).not.toMatch(/Bcc/i);
    expect(head).not.toMatch(/^In-Reply-To:/m);
    expect(head).toMatch(/^References: <bare@example.test>$/m);
  });
});

describe('buildRfc822', () => {
  it('builds a plain text UTF-8 message that parses back', async () => {
    const raw = await buildRfc822(MSG, {
      messageId: '<fixed-1@example.test>',
      date: new Date('2026-12-08T10:00:00Z'),
    });
    const parsed = await simpleParser(raw);
    expect(parsed.subject).toBe('Dotaz na fakturu');
    expect(parsed.text?.trim()).toBe('Dobrý den,\nposílám dotaz.');
    expect(parsed.messageId).toBe('<fixed-1@example.test>');
    expect(parsed.date?.toISOString()).toBe('2026-12-08T10:00:00.000Z');
    expect(parsed.from?.value[0]).toMatchObject({ name: 'Uživatel', address: 'user@example.test' });
    expect(parsed.to).toMatchObject({ value: [{ address: 'alice@example.test' }] });
    expect(parsed.cc).toMatchObject({ value: [{ address: 'bob@example.test' }] });
    expect(parsed.html).toBeFalsy();
    expect(parsed.attachments).toHaveLength(0);
    const head = raw.toString('utf8').split('\r\n\r\n')[0] ?? '';
    expect(head).toMatch(/^Content-Type: text\/plain; charset=utf-8/m);
    expect(head).not.toMatch(/^In-Reply-To:/m);
    expect(head).not.toMatch(/^References:/m);
  });

  it('adds In-Reply-To and References when given', async () => {
    const raw = await buildRfc822({
      ...MSG,
      inReplyTo: '<orig@example.test>',
      references: ['<root@example.test>', '<orig@example.test>'],
    });
    const parsed = await simpleParser(raw);
    expect(parsed.inReplyTo).toBe('<orig@example.test>');
    expect(parsed.references).toEqual(['<root@example.test>', '<orig@example.test>']);
  });

  it('generates a Message-ID and Date when not supplied', async () => {
    const parsed = await simpleParser(await buildRfc822(MSG));
    expect(parsed.messageId).toMatch(/^<.+@example\.test>$/);
    expect(parsed.date).toBeInstanceOf(Date);
  });

  it('cannot be used for header injection through the subject', async () => {
    const raw = await buildRfc822({ ...MSG, subject: 'Hi\r\nBcc: evil@example.test' });
    const parsed = await simpleParser(raw);
    expect(parsed.headers.has('bcc')).toBe(false);
    expect(parsed.subject).not.toContain('\n');
  });
});

describe('envelopeAddress', () => {
  it('extracts the bare address', () => {
    expect(envelopeAddress('Uživatel <user@example.test>')).toBe('user@example.test');
    expect(envelopeAddress('plain@example.test')).toBe('plain@example.test');
    expect(() => envelopeAddress('   ')).toThrow();
  });
});

function fakeTransport(overrides: Partial<SmtpTransportLike> = {}): {
  transport: SmtpTransportLike;
  sendMail: ReturnType<typeof vi.fn>;
  verify: ReturnType<typeof vi.fn>;
  close: ReturnType<typeof vi.fn>;
} {
  const sendMail = vi.fn(async () => ({
    messageId: '<nodemailer-random@example.test>',
    accepted: ['alice@example.test', 'bob@example.test'],
    rejected: [],
  }));
  const verify = vi.fn(async () => true);
  const close = vi.fn();
  return {
    transport: { sendMail, verify, close, ...overrides } as SmtpTransportLike,
    sendMail,
    verify,
    close,
  };
}

describe('createSmtpSender', () => {
  const base = { username: 'user@example.test', getPassword: async () => 'not-a-real-password' };

  it('uses implicit TLS for security "tls" and validates certificates', async () => {
    const { transport } = fakeTransport();
    const seen: SMTPTransportOptions[] = [];
    const sender = createSmtpSender({
      ...base,
      endpoint: { host: 'smtp.example.test', port: 465, security: 'tls' },
      insecureTls: false,
      transportFactory: (o) => (seen.push(o), transport),
    });
    await sender.verify();
    expect(seen[0]).toMatchObject({
      host: 'smtp.example.test',
      port: 465,
      secure: true,
      requireTLS: false,
      servername: 'smtp.example.test',
      logger: false,
      auth: { user: 'user@example.test', pass: 'not-a-real-password' },
      tls: { rejectUnauthorized: true, servername: 'smtp.example.test' },
    });
  });

  it('requires STARTTLS for security "starttls"', async () => {
    const { transport } = fakeTransport();
    const seen: SMTPTransportOptions[] = [];
    const sender = createSmtpSender({
      ...base,
      endpoint: { host: 'smtp.example.test', port: 587, security: 'starttls' },
      insecureTls: false,
      transportFactory: (o) => (seen.push(o), transport),
    });
    await sender.verify();
    expect(seen[0]).toMatchObject({ port: 587, secure: false, requireTLS: true });
  });

  it('relaxes certificate validation only with insecureTls', async () => {
    const { transport } = fakeTransport();
    const seen: SMTPTransportOptions[] = [];
    const sender = createSmtpSender({
      ...base,
      endpoint: { host: 'smtp.example.test', port: 465, security: 'tls' },
      insecureTls: true,
      transportFactory: (o) => (seen.push(o), transport),
    });
    await sender.verify();
    expect(seen[0]?.tls).toMatchObject({ rejectUnauthorized: false });
  });

  it('verify() calls transporter.verify and closes the transport', async () => {
    const t = fakeTransport();
    const sender = createSmtpSender({
      ...base,
      endpoint: { host: 'h.example.test', port: 465, security: 'tls' },
      insecureTls: false,
      transportFactory: () => t.transport,
    });
    await sender.verify();
    expect(t.verify).toHaveBeenCalledTimes(1);
    expect(t.sendMail).not.toHaveBeenCalled();
    expect(t.close).toHaveBeenCalledTimes(1);
  });

  it('send() transmits the exact raw bytes with an explicit envelope', async () => {
    const t = fakeTransport();
    const sender = createSmtpSender({
      ...base,
      endpoint: { host: 'h.example.test', port: 465, security: 'tls' },
      insecureTls: false,
      transportFactory: () => t.transport,
    });
    const raw = await buildRfc822(MSG, { messageId: '<approved-1@example.test>' });
    const res = await sender.send(MSG, raw);
    expect(t.sendMail).toHaveBeenCalledTimes(1);
    const arg = t.sendMail.mock.calls[0]?.[0] as { envelope: unknown; raw: Buffer; [k: string]: unknown };
    expect(arg.raw).toBe(raw);
    expect(arg.envelope).toEqual({
      from: 'user@example.test',
      to: ['alice@example.test', 'bob@example.test'],
    });
    // nothing that would make nodemailer rebuild the message
    expect(Object.keys(arg).sort()).toEqual(['envelope', 'raw']);
    expect(res).toEqual({
      messageId: '<approved-1@example.test>',
      accepted: ['alice@example.test', 'bob@example.test'],
      rejected: [],
    });
    expect(t.close).toHaveBeenCalledTimes(1);
  });

  it('send() normalises accepted/rejected address objects', async () => {
    const t = fakeTransport({
      sendMail: async () => ({
        messageId: '<x@example.test>',
        accepted: [{ address: 'alice@example.test', name: '' }],
        rejected: ['bob@example.test'],
      }),
    });
    const sender = createSmtpSender({
      ...base,
      endpoint: { host: 'h.example.test', port: 465, security: 'tls' },
      insecureTls: false,
      transportFactory: () => t.transport,
    });
    const res = await sender.send({ ...MSG, cc: [] }, Buffer.from('Subject: x\r\n\r\nbody'));
    // no Message-ID in raw -> falls back to the transport's value
    expect(res).toEqual({
      messageId: '<x@example.test>',
      accepted: ['alice@example.test'],
      rejected: ['bob@example.test'],
    });
  });

  it('classifies transport failures and still closes the transport', async () => {
    const err = Object.assign(new Error('Invalid login: 535 5.7.8 Authentication failed'), { code: 'EAUTH' });
    const t = fakeTransport({
      verify: async () => {
        throw err;
      },
    });
    const sender = createSmtpSender({
      ...base,
      endpoint: { host: 'h.example.test', port: 465, security: 'tls' },
      insecureTls: false,
      transportFactory: () => t.transport,
    });
    await expect(sender.verify()).rejects.toMatchObject({ category: 'auth_failed' });
    expect(t.close).toHaveBeenCalledTimes(1);
  });

  it('refuses to send without recipients and never touches the transport', async () => {
    const t = fakeTransport();
    const sender = createSmtpSender({
      ...base,
      endpoint: { host: 'h.example.test', port: 465, security: 'tls' },
      insecureTls: false,
      transportFactory: () => t.transport,
    });
    await expect(sender.send({ ...MSG, to: [], cc: [] }, Buffer.from('x'))).rejects.toMatchObject({
      category: 'config',
    });
    expect(t.sendMail).not.toHaveBeenCalled();
  });

  it('reads the password lazily, once per operation', async () => {
    const getPassword = vi.fn(async () => 'not-a-real-password');
    const t = fakeTransport();
    const factory = vi.fn(() => t.transport);
    const sender = createSmtpSender({
      username: 'u',
      getPassword,
      endpoint: { host: 'h.example.test', port: 465, security: 'tls' },
      insecureTls: false,
      transportFactory: factory,
    });
    expect(getPassword).not.toHaveBeenCalled();
    expect(factory).not.toHaveBeenCalled();
    await sender.verify();
    await sender.verify();
    expect(getPassword).toHaveBeenCalledTimes(2);
    sender.close();
  });

  it('close() closes transports that are still open', async () => {
    let release: (v: unknown) => void = () => undefined;
    const verify = vi.fn(() => new Promise((r) => (release = r)));
    const t = fakeTransport({ verify });
    const sender = createSmtpSender({
      ...base,
      endpoint: { host: 'h.example.test', port: 465, security: 'tls' },
      insecureTls: false,
      transportFactory: () => t.transport,
    });
    const pending = sender.verify();
    await vi.waitFor(() => expect(verify).toHaveBeenCalled());
    sender.close();
    expect(t.close).toHaveBeenCalledTimes(1);
    release(true);
    await pending;
  });
});
