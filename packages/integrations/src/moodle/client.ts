import type { z } from 'zod';
import { lmsFetch } from './http.js';
import { PublicConfig, SiteInfo } from './schemas.js';

/**
 * The ONLY Moodle web-service functions Alfred may call. Every one of them is read-only: nothing here can submit,
 * post, attempt, enrol or grade. There is deliberately no way to call a function outside this list.
 */
export const READ_FUNCTIONS = [
  'core_webservice_get_site_info',
  'core_enrol_get_users_courses',
  'core_course_get_enrolled_courses_by_timeline_classification',
  'core_course_get_courses_by_field',
  'core_course_get_contents',
  'core_course_get_updates_since',
  'mod_assign_get_assignments',
  'mod_assign_get_submission_status',
  'mod_quiz_get_quizzes_by_courses',
  'mod_quiz_get_user_attempts',
  'mod_quiz_get_user_best_grade',
  'core_calendar_get_action_events_by_timesort',
  'mod_forum_get_forums_by_courses',
  'mod_forum_get_forum_discussions',
  'mod_forum_get_forum_discussions_paginated',
  'gradereport_user_get_grade_items',
] as const;
export type MoodleFunction = (typeof READ_FUNCTIONS)[number];
const ALLOWED = new Set<string>(READ_FUNCTIONS);

export type MoodleErrorCode =
  | 'invalid_login'
  | 'invalid_token'
  | 'auth_blocked'
  | 'webservices_disabled'
  | 'service_unavailable'
  | 'action_required'
  | 'not_allowed'
  | 'unsupported_function'
  | 'invalid_response'
  | 'unsafe_url'
  | 'too_large'
  | 'moodle_error'
  | 'unavailable';

/** Messages are ours or Moodle's short error text: never a token, a password or request content. */
export class MoodleError extends Error {
  constructor(
    readonly code: MoodleErrorCode,
    message: string,
    readonly transient = false,
  ) {
    super(message);
    this.name = 'MoodleError';
  }
}

const AUTH_CODES: Record<string, MoodleErrorCode> = {
  invalidlogin: 'invalid_login',
  invalidtoken: 'invalid_token',
  enablewsdescription: 'webservices_disabled',
  webservicesnotenabled: 'webservices_disabled',
  servicenotavailable: 'service_unavailable',
  sitepolicynotagreed: 'action_required',
  forcepasswordchangenotice: 'action_required',
  restoredaccountresetpassword: 'action_required',
  usernotfullysetup: 'action_required',
  accessexception: 'not_allowed',
  nopermissions: 'not_allowed',
  requireloginerror: 'not_allowed',
  coursehidden: 'not_allowed',
};

function moodleError(code: string | undefined, message: string | undefined): MoodleError {
  const c = (code ?? '').toLowerCase();
  const mapped = AUTH_CODES[c] ?? 'moodle_error';
  const transient = c === 'sitemaintenance';
  return new MoodleError(
    transient ? 'unavailable' : mapped,
    `${(message ?? 'Moodle error').slice(0, 200)}${c ? ` (${c})` : ''}`,
    transient,
  );
}

/** Moodle REST encoding: nested objects and arrays become `a[0][name]=x`; booleans are 1/0. */
export function encodeParams(params: Record<string, unknown>): URLSearchParams {
  const out = new URLSearchParams();
  const add = (key: string, v: unknown) => {
    if (v === undefined || v === null) return;
    if (Array.isArray(v)) v.forEach((x, i) => add(`${key}[${i}]`, x));
    else if (typeof v === 'object')
      for (const [k, x] of Object.entries(v as Record<string, unknown>)) add(`${key}[${k}]`, x);
    else out.append(key, typeof v === 'boolean' ? (v ? '1' : '0') : String(v));
  };
  for (const [k, v] of Object.entries(params)) add(k, v);
  return out;
}

/** Where the Moodle token is cached (sealed in Postgres by the MCP server). */
export interface TokenStore {
  load(): Promise<string | undefined>;
  save(token: string): Promise<void>;
  clear(): Promise<void>;
}

export interface MoodleClientOptions {
  baseUrl: string;
  /** An independently provisioned token (LMS_TOKEN), or a username + password exchanged at /login/token.php. */
  auth: { token: string } | { username: string; password: string };
  store?: TokenStore;
  /** Called once when the credentials are rejected; no further login is attempted by this client. */
  onAuthFailure?: (e: MoodleError) => void | Promise<void>;
  /** A previous run already found these exact credentials invalid: do not try them again. */
  blocked?: string;
  fetch?: typeof fetch;
  timeoutMs?: number;
  /** Parallel requests to the LMS (be gentle with the university's server). */
  concurrency?: number;
  retries?: number;
  /** Test seam for backoff waits. */
  sleep?: (ms: number) => Promise<void>;
}

export interface Downloaded {
  data: Buffer;
  mimeType: string;
}

/** A small FIFO semaphore. */
class Gate {
  private active = 0;
  private readonly queue: Array<() => void> = [];
  constructor(private readonly max: number) {}
  async run<T>(f: () => Promise<T>): Promise<T> {
    if (this.active >= this.max) await new Promise<void>((r) => this.queue.push(r));
    this.active++;
    try {
      return await f();
    } finally {
      this.active--;
      this.queue.shift()?.();
    }
  }
}

/**
 * Typed, read-only Moodle web-service client. The token never leaves this object: it is sent in POST bodies (not
 * URLs), never returned, logged or put into an error message.
 */
export class MoodleClient {
  readonly origin: string;
  private token?: string;
  private login?: Promise<string>;
  private blocked?: string;
  private site?: SiteInfo;
  private functions?: Set<string>;
  private readonly gate: Gate;
  /** Calls and time spent talking to Moodle (diagnostics; reset by the caller). */
  stats = { calls: 0, ms: 0, retries: 0 };

  constructor(private readonly o: MoodleClientOptions) {
    const u = new URL(o.baseUrl);
    if (u.protocol !== 'https:' && u.hostname !== '127.0.0.1' && u.hostname !== 'localhost')
      throw new MoodleError('unsafe_url', 'the LMS must be reached over HTTPS');
    this.origin = u.origin;
    this.blocked = o.blocked;
    this.gate = new Gate(o.concurrency ?? 3);
    if ('token' in o.auth) this.token = o.auth.token;
  }

  private get usesPassword() {
    return 'username' in this.o.auth;
  }

  private async http(path: string, body: URLSearchParams, timeoutMs?: number): Promise<Response> {
    const t0 = Date.now();
    this.stats.calls++;
    try {
      return await (this.o.fetch ?? lmsFetch)(`${this.origin}${path}`, {
        method: 'POST',
        headers: {
          'content-type': 'application/x-www-form-urlencoded',
          accept: 'application/json',
        },
        body,
        redirect: 'manual',
        signal: AbortSignal.timeout(timeoutMs ?? this.o.timeoutMs ?? 20_000),
      });
    } catch (e) {
      const timeout = e instanceof Error && (e.name === 'TimeoutError' || e.name === 'AbortError');
      throw new MoodleError(
        'unavailable',
        timeout ? 'the LMS did not answer in time' : 'could not reach the LMS',
        true,
      );
    } finally {
      this.stats.ms += Date.now() - t0;
    }
  }

  /** Transient failures (network, timeout, 5xx, 429, maintenance) are retried: every call here is a read. */
  private async withRetry<T>(f: () => Promise<T>): Promise<T> {
    const max = this.o.retries ?? 2;
    for (let i = 0; ; i++) {
      try {
        return await this.gate.run(f);
      } catch (e) {
        if (!(e instanceof MoodleError) || !e.transient || i >= max) throw e;
        this.stats.retries++;
        await (this.o.sleep ?? ((ms) => new Promise((r) => setTimeout(r, ms))))(400 * 3 ** i);
      }
    }
  }

  private async json(res: Response): Promise<unknown> {
    if (res.status >= 300 && res.status < 400)
      throw new MoodleError('not_allowed', 'the LMS redirected the request (not signed in?)');
    if (res.status === 429 || res.status >= 500)
      throw new MoodleError('unavailable', `the LMS answered HTTP ${res.status}`, true);
    if (!res.ok) throw new MoodleError('moodle_error', `the LMS answered HTTP ${res.status}`);
    try {
      return await res.json();
    } catch {
      throw new MoodleError('invalid_response', 'the LMS did not return JSON');
    }
  }

  /** Exchange username + password for a token. One attempt at a time; never repeated after a rejection. */
  private async authenticate(): Promise<string> {
    if (this.blocked) throw new MoodleError('auth_blocked', this.blocked);
    if (!this.usesPassword)
      throw new MoodleError('invalid_token', 'the configured LMS_TOKEN was rejected');
    this.login ??= (async () => {
      const a = this.o.auth as { username: string; password: string };
      const res = await this.withRetry(() =>
        this.http(
          '/login/token.php',
          new URLSearchParams({
            username: a.username,
            password: a.password,
            service: 'moodle_mobile_app',
          }),
        ),
      );
      const j = (await this.json(res)) as { token?: unknown; error?: string; errorcode?: string };
      if (typeof j.token !== 'string' || !/^[A-Za-z0-9]{16,128}$/.test(j.token))
        throw j.errorcode || j.error
          ? moodleError(j.errorcode, j.error)
          : new MoodleError('invalid_response', 'the LMS login returned no token');
      await this.o.store?.save(j.token);
      return j.token;
    })().finally(() => (this.login = undefined));
    try {
      this.token = await this.login;
      return this.token;
    } catch (e) {
      // Wrong credentials are never retried (account lockout). Other refusals (site policy not accepted...) can be
      // fixed in the browser, so the next sync may try again.
      if (e instanceof MoodleError && e.code === 'invalid_login') await this.block(e);
      throw e;
    }
  }

  private async block(e: MoodleError) {
    if (this.blocked) return;
    this.blocked = e.message;
    await this.o.onAuthFailure?.(e);
  }

  private async currentToken(): Promise<string> {
    if (this.blocked) throw new MoodleError('auth_blocked', this.blocked);
    if (this.token) return this.token;
    const cached = await this.o.store?.load();
    if (cached) return (this.token = cached);
    return this.authenticate();
  }

  /** A rejected token: a password login gets exactly one fresh token; LMS_TOKEN cannot be renewed. */
  private async renew(stale: string): Promise<string> {
    if (this.token && this.token !== stale) return this.token; // someone else already renewed it
    this.token = undefined;
    await this.o.store?.clear();
    if (!this.usesPassword) {
      const e = new MoodleError('invalid_token', 'the configured LMS_TOKEN is invalid or expired');
      await this.block(e);
      throw e;
    }
    return this.authenticate();
  }

  private async rest(token: string, fn: string, params: Record<string, unknown>): Promise<unknown> {
    const body = encodeParams(params);
    body.set('wstoken', token);
    body.set('wsfunction', fn);
    body.set('moodlewsrestformat', 'json');
    body.set('moodlewssettingfilter', 'true');
    body.set('moodlewssettingfileurl', 'true');
    const j = await this.withRetry(async () =>
      this.json(await this.http('/webservice/rest/server.php', body)),
    );
    // Moodle reports errors with HTTP 200.
    if (j && typeof j === 'object' && !Array.isArray(j) && 'exception' in j) {
      const x = j as { errorcode?: string; message?: string };
      throw moodleError(x.errorcode, x.message);
    }
    return j;
  }

  /** Call an allowlisted read-only function and validate the response shape. */
  async call<S extends z.ZodType>(
    fn: MoodleFunction,
    params: Record<string, unknown>,
    schema: S,
  ): Promise<z.infer<S>> {
    if (!ALLOWED.has(fn)) throw new MoodleError('not_allowed', `${fn} is not an allowed function`);
    if (fn !== 'core_webservice_get_site_info') {
      await this.siteInfo();
      if (this.functions && !this.functions.has(fn))
        throw new MoodleError('unsupported_function', `this LMS does not offer ${fn}`);
    }
    let token = await this.currentToken();
    let raw: unknown;
    try {
      raw = await this.rest(token, fn, params);
    } catch (e) {
      if (!(e instanceof MoodleError) || e.code !== 'invalid_token') throw e;
      token = await this.renew(token);
      raw = await this.rest(token, fn, params);
    }
    const r = schema.safeParse(raw);
    if (!r.success) {
      const at = r.error.issues[0]?.path.join('.') ?? '';
      throw new MoodleError(
        'invalid_response',
        `unexpected ${fn} response${at ? ` at ${at}` : ''}`,
      );
    }
    return r.data;
  }

  /** Who we are and which functions the token may call (cached for the client's lifetime). */
  async siteInfo(): Promise<SiteInfo> {
    if (this.site) return this.site;
    const s = await this.call('core_webservice_get_site_info', {}, SiteInfo);
    const names = (s.functions ?? []).map((f) => f.name);
    // An empty list means the site does not tell us; then every function is tried and may fail individually.
    this.functions = names.length ? new Set(names) : undefined;
    return (this.site = s);
  }

  supports(fn: MoodleFunction): boolean {
    return !this.functions || this.functions.has(fn);
  }

  /** Forget cached site info (a new sync re-reads it, e.g. after the site enabled more functions). */
  resetSite() {
    this.site = undefined;
    this.functions = undefined;
  }

  /** Public, unauthenticated mobile configuration: are web services / mobile services on? */
  async publicConfig() {
    const r = await (this.o.fetch ?? lmsFetch)(`${this.origin}/lib/ajax/service-nologin.php`, {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify([{ index: 0, methodname: 'tool_mobile_get_public_config', args: {} }]),
      redirect: 'manual',
      signal: AbortSignal.timeout(10_000),
    });
    const p = PublicConfig.safeParse(await r.json().catch(() => null));
    return p.success && !p.data[0]!.error ? (p.data[0]!.data ?? null) : null;
  }

  /**
   * Download a file Moodle itself listed (a `fileurl` from a synced record, never a model-supplied URL). Same origin
   * and pluginfile paths only; the token goes in the POST body; no redirects; hard size cap while streaming.
   */
  async download(fileUrl: string, maxBytes: number): Promise<Downloaded> {
    let u: URL;
    try {
      u = new URL(fileUrl);
    } catch {
      throw new MoodleError('unsafe_url', 'not a valid file reference');
    }
    if (u.origin !== this.origin)
      throw new MoodleError('unsafe_url', 'file is not on the configured LMS');
    if (u.pathname.startsWith('/pluginfile.php/')) u.pathname = `/webservice${u.pathname}`; // the token-authenticated variant
    if (!u.pathname.startsWith('/webservice/pluginfile.php/'))
      throw new MoodleError('unsafe_url', 'not an LMS file');
    u.searchParams.delete('token');
    u.searchParams.delete('wstoken');
    const fetchOnce = async (token: string) =>
      this.withRetry(async () => {
        const t0 = Date.now();
        this.stats.calls++;
        let res: Response;
        try {
          res = await (this.o.fetch ?? lmsFetch)(u.toString(), {
            method: 'POST',
            headers: { 'content-type': 'application/x-www-form-urlencoded' },
            body: new URLSearchParams({ token }),
            redirect: 'manual',
            signal: AbortSignal.timeout(60_000),
          });
        } catch {
          throw new MoodleError('unavailable', 'the LMS did not deliver the file in time', true);
        } finally {
          this.stats.ms += Date.now() - t0;
        }
        const type = (res.headers.get('content-type') ?? 'application/octet-stream')
          .split(';')[0]!
          .trim()
          .toLowerCase();
        if (res.status >= 300 && res.status < 400)
          throw new MoodleError('not_allowed', 'the LMS redirected the download (not signed in?)');
        if (res.status === 429 || res.status >= 500)
          throw new MoodleError('unavailable', `the LMS answered HTTP ${res.status}`, true);
        if (type === 'application/json' || !res.ok) {
          // Errors come back as small JSON bodies ({error, errorcode}).
          const j = (await res.json().catch(() => ({}))) as { errorcode?: string; error?: string };
          throw j.errorcode
            ? moodleError(j.errorcode, j.error)
            : new MoodleError('moodle_error', `the LMS answered HTTP ${res.status}`);
        }
        const declared = Number(res.headers.get('content-length') ?? 0);
        if (declared > maxBytes)
          throw new MoodleError('too_large', 'the file is over the size limit');
        const chunks: Uint8Array[] = [];
        let size = 0;
        const reader = res.body?.getReader();
        if (reader)
          for (;;) {
            const { done, value } = await reader.read();
            if (done) break;
            size += value.byteLength;
            if (size > maxBytes) {
              await reader.cancel();
              throw new MoodleError('too_large', 'the file is over the size limit');
            }
            chunks.push(value);
          }
        return { data: Buffer.concat(chunks), mimeType: type };
      });
    const token = await this.currentToken();
    try {
      return await fetchOnce(token);
    } catch (e) {
      if (!(e instanceof MoodleError) || e.code !== 'invalid_token') throw e;
      return fetchOnce(await this.renew(token));
    }
  }
}
