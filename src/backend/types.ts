export interface Address {
  name?: string;
  address: string;
}

export interface FolderInfo {
  path: string;
  name: string;
  delimiter: string;
  specialUse?: string;
  flags: string[];
  subscribed?: boolean;
}

export interface FolderStatus {
  path: string;
  messages: number;
  unseen: number;
  uidValidity: number;
}

export interface SearchCriteria {
  from?: string;
  to?: string;
  subject?: string;
  text?: string;
  since?: Date;
  before?: Date;
  seen?: boolean;
  flagged?: boolean;
}

export interface SearchResult {
  uidValidity: number;
  /** Newest first. */
  uids: number[];
  clientSideFilter: boolean;
}

export interface EnvelopeSummary {
  uid: number;
  uidValidity: number;
  folder: string;
  messageId?: string;
  inReplyTo?: string;
  from: Address[];
  to: Address[];
  cc: Address[];
  replyTo: Address[];
  subject: string;
  /** ISO 8601. */
  date?: string;
  flags: string[];
  size: number;
  hasAttachments: boolean;
}

export interface RawMessage {
  uidValidity: number;
  source: Buffer;
  truncated: boolean;
  size: number;
}

export interface MailBackend {
  readonly accountId: string;
  capabilities(): Promise<string[]>;
  listFolders(): Promise<FolderInfo[]>;
  folderStatus(path: string): Promise<FolderStatus>;
  search(path: string, criteria: SearchCriteria): Promise<SearchResult>;
  fetchEnvelopes(path: string, uids: number[]): Promise<EnvelopeSummary[]>;
  /** MUST NOT set \Seen (readOnly lock + BODY.PEEK). Returns at most maxBytes of source. */
  fetchSource(path: string, uid: number, maxBytes: number): Promise<RawMessage>;
  addFlags(path: string, uids: number[], flags: string[]): Promise<void>;
  removeFlags(path: string, uids: number[], flags: string[]): Promise<void>;
  move(path: string, uids: number[], destination: string): Promise<void>;
  append(path: string, raw: Buffer | string, flags: string[]): Promise<{ uid?: number }>;
  close(): Promise<void>;
}
// THERE IS DELIBERATELY NO expunge/delete METHOD. Structural guarantee for "no permanent delete".
