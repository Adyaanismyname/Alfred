/**
 * Voice notes through Cloudflare Workers AI (a Whisper model whose input is `{ audio: <base64> }`, such as
 * @cf/openai/whisper-large-v3-turbo). The model name comes from configuration only. Speech out and image
 * description are not offered here, so those capabilities are off.
 */
import { MediaError, type Media } from './groq.js';

export interface CloudflareMediaOptions {
  accountId: string;
  apiToken: string;
  sttModel: string;
  timeoutMs?: number;
  fetch?: typeof fetch;
}

export class CloudflareMedia implements Media {
  constructor(private readonly o: CloudflareMediaOptions) {}

  readonly canTranscribe = true;
  readonly canSpeak = false;
  readonly canSee = false;

  async transcribe(audio: Uint8Array): Promise<string> {
    const res = await (this.o.fetch ?? fetch)(
      `https://api.cloudflare.com/client/v4/accounts/${this.o.accountId}/ai/run/${this.o.sttModel}`,
      {
        method: 'POST',
        headers: {
          authorization: `Bearer ${this.o.apiToken}`,
          'content-type': 'application/json',
        },
        body: JSON.stringify({ audio: Buffer.from(audio).toString('base64') }),
        signal: AbortSignal.timeout(this.o.timeoutMs ?? 60_000),
      },
    );
    // Never include the response body: providers sometimes echo request content.
    if (!res.ok) throw new MediaError(`transcription failed with HTTP ${res.status}`);
    const body = (await res.json()) as { result?: { text?: unknown }; text?: unknown };
    const text = body.result?.text ?? body.text;
    if (typeof text !== 'string') throw new MediaError('transcription returned no text');
    return text.trim();
  }

  async synthesize(): Promise<Uint8Array> {
    throw new MediaError('text-to-speech is not configured');
  }
  async describeImage(): Promise<string> {
    throw new MediaError('vision is not configured');
  }
}
