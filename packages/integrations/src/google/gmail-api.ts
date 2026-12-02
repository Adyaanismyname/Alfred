import type { RawMessage } from './gmail-parse.js';

const BASE = 'https://gmail.googleapis.com/gmail/v1/users/me';
/** The media-upload endpoint: needed for messages with files (the JSON endpoint caps the request at a few MB). */
const UPLOAD = 'https://gmail.googleapis.com/upload/gmail/v1/users/me';

/** Gmail answered with an HTTP error. A 4xx on a send means the email was NOT sent. */
export class GmailApiError extends Error {
  constructor(
    readonly status: number,
    message: string,
  ) {
    super(message);
    this.name = 'GmailApiError';
  }
}

export interface GmailApiOptions {
  /** Test seam. */
  fetch?: typeof fetch;
  timeoutMs?: number;
}

/**
 * Thin Gmail REST client for one account. `token` hands out a valid access token (GoogleAccessTokens.get).
 * Network failures and timeouts are rethrown as they are: for a send they mean "outcome unknown".
 */
export class GmailApi {
  constructor(
    private readonly token: () => Promise<string>,
    private readonly o: GmailApiOptions = {},
  ) {}

  private async call<T>(
    method: 'GET' | 'POST' | 'DELETE',
    path: string,
    body?: unknown,
    upload?: { contentType: string; data: Buffer },
  ): Promise<T> {
    const res = await (this.o.fetch ?? fetch)(upload ? `${UPLOAD}${path}` : `${BASE}${path}`, {
      method,
      headers: {
        authorization: `Bearer ${await this.token()}`,
        ...(upload
          ? { 'content-type': upload.contentType }
          : body === undefined
            ? {}
            : { 'content-type': 'application/json' }),
      },
      body: upload
        ? new Uint8Array(upload.data)
        : body === undefined
          ? undefined
          : JSON.stringify(body),
      signal: AbortSignal.timeout((this.o.timeoutMs ?? 20_000) * (upload ? 6 : 1)),
    });
    if (!res.ok) {
      // Only Google's own error text, which names the problem, never our request content.
      const msg = await res.json().then(
        (j: unknown) => (j as { error?: { message?: unknown } } | null)?.error?.message,
        () => undefined,
      );
      throw new GmailApiError(
        res.status,
        `Gmail API ${res.status}${typeof msg === 'string' ? `: ${msg.slice(0, 200)}` : ''}`,
      );
    }
    // DELETE answers with an empty body
    const text = await res.text();
    return (text ? JSON.parse(text) : undefined) as T;
  }

  async listMessageIds(q: string, max: number): Promise<string[]> {
    const p = new URLSearchParams({ q, maxResults: String(max) });
    const r = await this.call<{ messages?: Array<{ id: string }> }>('GET', `/messages?${p}`);
    return (r.messages ?? []).map((m) => m.id);
  }

  getMessage(id: string, format: 'metadata' | 'full'): Promise<RawMessage> {
    const p = new URLSearchParams({ format });
    if (format === 'metadata')
      for (const h of [
        'From',
        'To',
        'Cc',
        'Subject',
        'Date',
        'Reply-To',
        'List-Unsubscribe',
        'Content-Type',
      ])
        p.append('metadataHeaders', h);
    return this.call('GET', `/messages/${encodeURIComponent(id)}?${p}`);
  }

  /** One attachment's bytes (base64url in `data`). Read-only: covered by gmail.readonly. */
  getAttachment(
    messageId: string,
    attachmentId: string,
  ): Promise<{ size?: number; data?: string }> {
    return this.call(
      'GET',
      `/messages/${encodeURIComponent(messageId)}/attachments/${encodeURIComponent(attachmentId)}`,
    );
  }

  getThread(id: string): Promise<{ id: string; messages?: RawMessage[] }> {
    return this.call('GET', `/threads/${encodeURIComponent(id)}?format=full`);
  }

  createDraft(
    raw: string,
    threadId?: string,
    o: { upload?: boolean } = {},
  ): Promise<{ id: string; message: RawMessage }> {
    if (!o.upload)
      return this.call('POST', '/drafts', { message: { raw, ...(threadId ? { threadId } : {}) } });
    // multipart upload: JSON metadata (the thread) + the message itself as message/rfc822
    const boundary = `alfred-upload-${Date.now().toString(36)}`;
    const meta = JSON.stringify({ message: threadId ? { threadId } : {} });
    const data = Buffer.concat([
      Buffer.from(
        `--${boundary}\r\nContent-Type: application/json; charset=UTF-8\r\n\r\n${meta}\r\n` +
          `--${boundary}\r\nContent-Type: message/rfc822\r\n\r\n`,
      ),
      Buffer.from(raw, 'base64url'),
      Buffer.from(`\r\n--${boundary}--\r\n`),
    ]);
    return this.call('POST', '/drafts?uploadType=multipart', undefined, {
      contentType: `multipart/related; boundary=${boundary}`,
      data,
    });
  }

  getDraft(id: string): Promise<{ id: string; message: RawMessage }> {
    return this.call('GET', `/drafts/${encodeURIComponent(id)}?format=full`);
  }

  /** Removes a draft (Gmail answers 404 when it is already gone or was sent). */
  deleteDraft(id: string): Promise<void> {
    return this.call('DELETE', `/drafts/${encodeURIComponent(id)}`);
  }

  sendDraft(id: string): Promise<{ id: string; threadId: string; labelIds?: string[] }> {
    return this.call('POST', '/drafts/send', { id });
  }
}
