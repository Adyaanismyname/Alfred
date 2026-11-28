import { describe, expect, it } from 'vitest';
import { z } from 'zod';
import {
  docx,
  FakeMoodle,
  ORIGIN,
  PASSWORD,
  pdf,
  pptx,
  USERNAME,
  zip,
} from '../../../tests/helpers/fake-moodle.js';
import { documentKind, extractDocument, readZip } from './documents.js';
import {
  assignmentStatus,
  diagnose,
  encodeParams,
  MoodleClient,
  MoodleError,
  quizStatus,
  submissionOf,
  UserCourses,
  type TokenStore,
} from './moodle.js';

const mk = (m: FakeMoodle, extra: Partial<ConstructorParameters<typeof MoodleClient>[0]> = {}) =>
  new MoodleClient({
    baseUrl: ORIGIN,
    auth: { username: USERNAME, password: PASSWORD },
    fetch: m.fetch,
    sleep: async () => {},
    ...extra,
  });
const memStore = (): TokenStore & { v?: string } => {
  const s: TokenStore & { v?: string } = {
    load: async () => s.v,
    save: async (t) => void (s.v = t),
    clear: async () => void (s.v = undefined),
  };
  return s;
};
const code = async (p: Promise<unknown>) => {
  try {
    await p;
    return 'no error';
  } catch (e) {
    return e instanceof MoodleError ? e.code : String(e);
  }
};

describe('Moodle REST encoding', () => {
  it('encodes nested arrays and objects the way Moodle expects', () => {
    const p = encodeParams({
      courseids: [3, 4],
      options: [{ name: 'x', value: true }],
      q: 'a b',
      skip: undefined,
    });
    expect(p.toString()).toBe(
      'courseids%5B0%5D=3&courseids%5B1%5D=4&options%5B0%5D%5Bname%5D=x&options%5B0%5D%5Bvalue%5D=1&q=a+b',
    );
  });
});

describe('MoodleClient', () => {
  it('signs in once, caches the token and reuses it', async () => {
    const m = new FakeMoodle();
    const store = memStore();
    const c = mk(m, { store });
    await c.call('core_enrol_get_users_courses', { userid: 42 }, UserCourses);
    await c.call('core_enrol_get_users_courses', { userid: 42 }, UserCourses);
    expect(m.logins).toBe(1);
    expect(store.v).toMatch(/^tok/);
    // a new client (restart) uses the cached token without signing in
    await mk(m, { store }).call('core_enrol_get_users_courses', { userid: 42 }, UserCourses);
    expect(m.logins).toBe(1);
  });

  it('concurrent first calls share one login', async () => {
    const m = new FakeMoodle();
    const c = mk(m);
    await Promise.all([1, 2, 3, 4].map(() => c.siteInfo()));
    expect(m.logins).toBe(1);
  });

  it('invalid credentials: one attempt, then blocked without touching the LMS again', async () => {
    const m = new FakeMoodle();
    const failures: string[] = [];
    const c = mk(m, {
      auth: { username: USERNAME, password: 'wrong' },
      onAuthFailure: (e) => void failures.push(e.code),
    });
    expect(await code(c.siteInfo())).toBe('invalid_login');
    expect(await code(c.siteInfo())).toBe('auth_blocked');
    expect(m.logins).toBe(1);
    expect(failures).toEqual(['invalid_login']);
    // a restart that was told these credentials failed does not try them
    expect(await code(mk(m, { blocked: 'rejected' }).siteInfo())).toBe('auth_blocked');
    expect(m.logins).toBe(1);
  });

  it('reports disabled web services', async () => {
    const m = new FakeMoodle();
    m.loginMode = 'disabled';
    expect(await code(mk(m).siteInfo())).toBe('webservices_disabled');
  });

  it('an expired token is renewed once and the call retried', async () => {
    const m = new FakeMoodle();
    const store = memStore();
    const c = mk(m, { store });
    await c.siteInfo();
    m.invalidateTokensOnNextCall = true;
    const r = await c.call('core_enrol_get_users_courses', { userid: 42 }, UserCourses);
    expect(r.length).toBe(3);
    expect(m.logins).toBe(2);
  });

  it('an invalid LMS_TOKEN is never "renewed" with a login', async () => {
    const m = new FakeMoodle();
    const c = new MoodleClient({
      baseUrl: ORIGIN,
      auth: { token: 'x'.repeat(32) },
      fetch: m.fetch,
    });
    expect(await code(c.siteInfo())).toBe('invalid_token');
    expect(m.logins).toBe(0);
  });

  it('refuses functions the site does not offer, without calling them', async () => {
    const m = new FakeMoodle();
    m.unsupported.add('gradereport_user_get_grade_items');
    const c = mk(m);
    expect(
      await code(
        c.call('gradereport_user_get_grade_items', { courseid: 1, userid: 42 }, z.unknown()),
      ),
    ).toBe('unsupported_function');
    expect(m.calls.some((x) => x.fn === 'gradereport_user_get_grade_items')).toBe(false);
    expect(c.supports('gradereport_user_get_grade_items')).toBe(false);
  });

  it('cannot call anything outside the read-only allowlist', async () => {
    const c = mk(new FakeMoodle());
    expect(await code(c.call('mod_assign_save_submission' as never, {}, z.unknown()))).toBe(
      'not_allowed',
    );
  });

  it('maps Moodle exceptions sent with HTTP 200, and rejects malformed responses', async () => {
    const m = new FakeMoodle();
    const c = mk(m);
    m.failing.set('mod_assign_get_assignments', 'exception');
    expect(
      await code(c.call('mod_assign_get_assignments', { courseids: [101] }, z.unknown())),
    ).toBe('moodle_error');
    m.failing.set('core_enrol_get_users_courses', 'malformed');
    expect(await code(c.call('core_enrol_get_users_courses', { userid: 42 }, UserCourses))).toBe(
      'invalid_response',
    );
  });

  it('retries transient failures a bounded number of times', async () => {
    const m = new FakeMoodle();
    const c = mk(m, { retries: 2 });
    await c.siteInfo();
    m.failing.set('core_enrol_get_users_courses', 'http503');
    expect(await code(c.call('core_enrol_get_users_courses', { userid: 42 }, UserCourses))).toBe(
      'unavailable',
    );
    expect(m.calls.filter((x) => x.fn === 'core_enrol_get_users_courses').length).toBe(3);
  });

  it('times out instead of hanging', async () => {
    const hang: typeof fetch = (_u, init) =>
      new Promise((_r, rej) =>
        init?.signal?.addEventListener('abort', () =>
          rej(Object.assign(new Error('aborted'), { name: 'TimeoutError' })),
        ),
      );
    const c = new MoodleClient({
      baseUrl: ORIGIN,
      auth: { token: 'a'.repeat(32) },
      fetch: hang,
      timeoutMs: 50,
      retries: 0,
    });
    expect(await code(c.siteInfo())).toBe('unavailable');
  });

  it('never puts the password or token in a URL, or the password anywhere but the login', async () => {
    const m = new FakeMoodle();
    const c = mk(m);
    await c.siteInfo();
    await c.download(
      `${ORIGIN}/webservice/pluginfile.php/9/mod_resource/content/1/syllabus.pdf`,
      1e6,
    );
    const token = [...m.tokens][0]!;
    for (const w of m.wire) {
      expect(w.url).not.toContain(token);
      expect(w.url).not.toContain(encodeURIComponent(PASSWORD));
      if (!w.url.endsWith('/login/token.php'))
        expect(w.body).not.toContain(encodeURIComponent(PASSWORD));
    }
  });

  it('downloads only Moodle file URLs on the configured origin, within the size limit', async () => {
    const m = new FakeMoodle();
    const c = mk(m);
    expect(
      await code(c.download('https://evil.example/webservice/pluginfile.php/9/x.pdf', 1e6)),
    ).toBe('unsafe_url');
    expect(await code(c.download(`${ORIGIN}/login/token.php`, 1e6))).toBe('unsafe_url');
    expect(await code(c.download('javascript:alert(1)', 1e6))).toBe('unsafe_url');
    expect(
      await code(
        c.download(`${ORIGIN}/webservice/pluginfile.php/9/mod_resource/content/1/syllabus.pdf`, 10),
      ),
    ).toBe('too_large');
    // a plain /pluginfile.php URL is fetched through the token-authenticated variant
    const f = await c.download(
      `${ORIGIN}/pluginfile.php/9/mod_resource/content/1/syllabus.pdf?forcedownload=1&token=leak`,
      1e6,
    );
    expect(f.mimeType).toBe('application/pdf');
    expect(m.wire.at(-1)!.url).toBe(
      `${ORIGIN}/webservice/pluginfile.php/9/mod_resource/content/1/syllabus.pdf?forcedownload=1`,
    );
  });

  it('diagnose reports capabilities without any credential, token or name', async () => {
    const m = new FakeMoodle();
    m.unsupported.add('gradereport_user_get_grade_items');
    const d = await diagnose(mk(m));
    expect(d).toMatchObject({
      reachable: true,
      webServices: true,
      mobileService: true,
      auth: 'ok',
      coursesVisible: 3,
    });
    expect(d.unavailableFeatures).toEqual(['grades']);
    const text = JSON.stringify(d);
    for (const secret of [PASSWORD, USERNAME, [...m.tokens][0]!, 'Student Name'])
      expect(text).not.toContain(secret);
    const bad = await diagnose(mk(m, { auth: { username: USERNAME, password: 'nope' } }));
    expect(bad.auth).toBe('invalid_login');
  });
});

describe('submission and quiz status', () => {
  const now = new Date('2026-12-01T12:00:00Z');
  const due = (h: number) => new Date(now.getTime() + h * 3600_000);
  const st = (status: string, timemodified = 0) =>
    submissionOf(
      { lastattempt: { submission: { status, timemodified }, submissionsenabled: true } },
      {},
    );
  it('reads the owner state and never completes work because a deadline passed', () => {
    expect(st('new').status).toBe('new');
    expect(st('draft').status).toBe('draft');
    expect(st('submitted', 100).status).toBe('submitted');
    expect(submissionOf({ lastattempt: { submissionsenabled: false } }, {}).status).toBe('offline');
    expect(submissionOf({}, {}).status).toBe('unknown');
    const a = (status: string, dueAt: Date | null, submittedAt?: string) =>
      assignmentStatus({ status, dueAt, data: { submittedAt } }, now);
    expect(a('new', due(5))).toBe('not_submitted');
    expect(a('new', due(-5))).toBe('overdue');
    expect(a('reopened', due(-5))).toBe('overdue');
    expect(a('new', null)).toBe('no_deadline');
    expect(a('draft', due(-5))).toBe('draft');
    expect(a('submitted', due(-5), due(-6).toISOString())).toBe('submitted');
    expect(a('submitted', due(-5), due(-1).toISOString())).toBe('submitted_late');
    expect(a('unknown', due(-5))).toBe('unknown');
    expect(a('offline', due(-5))).toBe('no_online_submission');
  });
  it('treats a negative Moodle grade as no grade and keeps feedback text', () => {
    const s = submissionOf(
      {
        feedback: {
          grade: { grade: '-1.00000' },
          plugins: [{ type: 'comments', editorfields: [{ text: '<p>Nice <b>work</b></p>' }] }],
        },
        lastattempt: { submission: { status: 'submitted' } },
      },
      {},
    );
    expect(s.score).toBeNull();
    expect(s.feedback).toBe('Nice work');
  });
  it('quiz states', () => {
    expect(quizStatus({ status: 'finished', dueAt: null }, now)).toBe('finished');
    expect(quizStatus({ status: 'none', dueAt: due(-1) }, now)).toBe('closed_not_attempted');
    expect(quizStatus({ status: 'none', dueAt: due(1) }, now)).toBe('not_attempted');
    expect(quizStatus({ status: 'unknown', dueAt: due(1) }, now)).toBe('unknown');
  });
});

describe('document extraction', () => {
  it('reads DOCX, PPTX (with slide refs), PDF (with page refs) and text', async () => {
    const d = await extractDocument(
      'application/octet-stream',
      'a.docx',
      docx(['Hello &amp; welcome', 'Second para']),
    );
    expect(d).toMatchObject({ source: 'docx', text: 'Hello & welcome\nSecond para' });
    const p = await extractDocument('', 'deck.pptx', pptx([['Title'], ['Point A', 'Point B']]));
    expect(p!.text).toBe('[slide 1]\nTitle\n\n[slide 2]\nPoint A\nPoint B');
    const f = await extractDocument(
      'application/pdf',
      'x.pdf',
      pdf(['First page text', 'Second page text']),
    );
    expect(f!.source).toBe('pdf');
    expect(f!.text).toMatch(/\[page 1\]\nFirst page text[\s\S]*\[page 2\]\nSecond page text/);
    expect((await extractDocument('text/plain', 'n.txt', Buffer.from('plain')))!.text).toBe(
      'plain',
    );
  });
  it('trusts magic bytes over the declared type, and does not read other archives', async () => {
    expect(documentKind('application/pdf', 'fake.pdf', Buffer.from('MZ\x90\x00binary'))).toBeNull();
    expect(await extractDocument('application/zip', 'code.zip', zip({ 'a.py': 'x' }))).toBeNull();
    expect(
      await extractDocument('application/x-msdownload', 'setup.exe', Buffer.from('MZ')),
    ).toBeNull();
  });
  it('refuses a zip bomb instead of inflating it', () => {
    const z = zip({ 'word/document.xml': 'x' });
    // forge the central directory's uncompressed size (offset 24 of the entry)
    const cd = z.indexOf(Buffer.from([0x50, 0x4b, 0x01, 0x02]));
    z.writeUInt32LE(0xfffffff0, cd + 24);
    expect(() => readZip(z, () => true)).toThrow(/size limit/);
  });
});
