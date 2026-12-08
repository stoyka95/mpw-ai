import type { AuditLog } from '../audit.js';
import type { Limits } from '../config/schema.js';
import { MpwError } from '../errors.js';
import { log } from '../log.js';
import { checkRecipients } from '../security/policy.js';
import type { Outbox, OutboxEntry } from './outbox.js';

export interface ApproveDeps {
  outbox: Outbox;
  limits: Limits;
  /**
   * The account's CURRENT config: the entry is re-checked against it at approval time (the config may have
   * changed since the entry was queued, and the entry file is only protected by a hash, not a signature).
   */
  account: { email: string; allowedRecipientDomains?: string[] | undefined };
  /** CLI: prints the whole message and returns true only for the exact answer `yes`. */
  confirm(entry: OutboxEntry): Promise<boolean>;
  /** SMTP send. */
  send(entry: OutboxEntry): Promise<{ messageId: string; raw: Buffer }>;
  /** APPEND to the Sent folder, best effort. */
  saveSentCopy(entry: OutboxEntry, raw: Buffer): Promise<void>;
  audit: AuditLog;
}

/**
 * Human approval of one outbox entry. Order: checks -> confirm -> send -> markSent -> saveSentCopy -> audit.
 * Refuses entries that are not pending, expired, tampered with (hash mismatch), over `sendPerHour`, with a
 * sender other than the account address, or whose recipients no longer pass the current recipient policy.
 *
 * The entry is claimed atomically (exclusive lock file `<id>.lock`) before it is sent, so two concurrent
 * approvals (two terminals) cannot both send it; a failed send leaves it `pending`.
 */
export async function approveEntry(id: string, deps: ApproveDeps): Promise<'sent' | 'declined'> {
  const { outbox, limits, audit } = deps;
  const entry = outbox.get(id);

  if (entry.status !== 'pending') {
    throw new MpwError('permission_denied', `Outbox entry ${id} is not pending (status: ${entry.status}).`);
  }
  if (outbox.isExpired(entry)) {
    audit.write({
      tool: 'outbox_approve',
      account: entry.account,
      result: 'denied',
      errorCategory: 'expired',
      outboxId: id,
    });
    throw new MpwError(
      'limit_exceeded',
      `Outbox entry ${id} has expired. Ask the assistant to create a new one.`,
    );
  }
  if (!outbox.verify(entry)) {
    audit.write({
      tool: 'outbox_approve',
      account: entry.account,
      result: 'denied',
      errorCategory: 'tampered',
      outboxId: id,
    });
    throw new MpwError(
      'permission_denied',
      `Outbox entry ${id} was modified after it was created (hash mismatch). Refusing to send.`,
    );
  }
  if (outbox.sentInLastHour(entry.account, id) >= limits.sendPerHour) {
    audit.write({
      tool: 'outbox_approve',
      account: entry.account,
      result: 'denied',
      errorCategory: 'limit_exceeded',
      outboxId: id,
    });
    throw new MpwError(
      'limit_exceeded',
      `Send limit reached: ${limits.sendPerHour} messages per hour for account "${entry.account}".`,
      {
        hint: 'Wait, or raise limits.sendPerHour in the config.',
      },
    );
  }

  if (entry.from.trim().toLowerCase() !== deps.account.email.trim().toLowerCase()) {
    audit.write({
      tool: 'outbox_approve',
      account: entry.account,
      result: 'denied',
      errorCategory: 'sender_mismatch',
      outboxId: id,
    });
    throw new MpwError(
      'permission_denied',
      `Outbox entry ${id} has a sender that is not the address of account "${entry.account}". Refusing to send.`,
    );
  }
  checkRecipients(entry.to, entry.cc, limits, deps.account.allowedRecipientDomains);

  // Human confirmation first (nothing is locked while the person reads), then the atomic claim.
  if (!(await deps.confirm(entry))) {
    audit.write({
      tool: 'outbox_approve',
      account: entry.account,
      result: 'denied',
      errorCategory: 'declined',
      outboxId: id,
    });
    return 'declined';
  }

  const release = outbox.lock(id);
  if (!release) {
    throw new MpwError(
      'permission_denied',
      `Outbox entry ${id} is already being approved by another process.`,
      {
        hint: 'If a previous approval crashed while sending, check the Sent folder and then delete the stale .lock file in the outbox directory.',
      },
    );
  }
  let keepLock = false;
  try {
    // Re-read under the lock: another process may have sent it or time may have passed while the person was reading.
    const fresh = outbox.get(id);
    if (fresh.status !== 'pending') {
      throw new MpwError('permission_denied', `Outbox entry ${id} is not pending (status: ${fresh.status}).`);
    }
    if (outbox.isExpired(fresh)) {
      audit.write({
        tool: 'outbox_approve',
        account: fresh.account,
        result: 'denied',
        errorCategory: 'expired',
        outboxId: id,
      });
      throw new MpwError(
        'limit_exceeded',
        `Outbox entry ${id} has expired. Ask the assistant to create a new one.`,
      );
    }
    if (!outbox.verify(fresh) || fresh.sha256 !== entry.sha256) {
      throw new MpwError(
        'permission_denied',
        `Outbox entry ${id} was modified while waiting for approval. Refusing to send.`,
      );
    }
    if (outbox.sentInLastHour(fresh.account, id) >= limits.sendPerHour) {
      audit.write({
        tool: 'outbox_approve',
        account: fresh.account,
        result: 'denied',
        errorCategory: 'limit_exceeded',
        outboxId: id,
      });
      throw new MpwError(
        'limit_exceeded',
        `Send limit reached: ${limits.sendPerHour} messages per hour for account "${fresh.account}".`,
        {
          hint: 'Wait, or raise limits.sendPerHour in the config.',
        },
      );
    }
    let sent: { messageId: string; raw: Buffer };
    try {
      sent = await deps.send(fresh);
    } catch (err) {
      audit.write({
        tool: 'outbox_approve',
        account: entry.account,
        result: 'error',
        errorCategory: 'send_failed',
        outboxId: id,
      });
      throw err;
    }
    try {
      outbox.markSent(id, sent.messageId);
    } catch (err) {
      // The message already left via SMTP; keep the lock so a retry cannot send it a second time.
      keepLock = true;
      throw err;
    }
    try {
      await deps.saveSentCopy(fresh, sent.raw);
    } catch (err) {
      log.warn('could not save a copy to the Sent folder', {
        outboxId: id,
        error: err instanceof Error ? err.message : String(err),
      });
    }
    audit.write({ tool: 'outbox_approve', account: entry.account, result: 'ok', outboxId: id });
    return 'sent';
  } finally {
    if (!keepLock) release();
  }
}
