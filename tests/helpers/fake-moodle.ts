import { crc32, deflateRawSync } from 'node:zlib';

/** Build a ZIP (deflated entries), enough for DOCX/PPTX fixtures. */
export function zip(files: Record<string, string>): Buffer {
  const locals: Buffer[] = [];
  const central: Buffer[] = [];
  let offset = 0;
  for (const [name, content] of Object.entries(files)) {
    const raw = Buffer.from(content, 'utf8');
    const comp = deflateRawSync(raw);
    const n = Buffer.from(name, 'utf8');
    const crc = crc32(raw);
    const lh = Buffer.alloc(30);
    lh.writeUInt32LE(0x04034b50, 0);
    lh.writeUInt16LE(20, 4);
    lh.writeUInt16LE(8, 8);
    lh.writeUInt32LE(crc, 14);
    lh.writeUInt32LE(comp.length, 18);
    lh.writeUInt32LE(raw.length, 22);
    lh.writeUInt16LE(n.length, 26);
    locals.push(lh, n, comp);
    const ch = Buffer.alloc(46);
    ch.writeUInt32LE(0x02014b50, 0);
    ch.writeUInt16LE(20, 4);
    ch.writeUInt16LE(20, 6);
    ch.writeUInt16LE(8, 10);
    ch.writeUInt32LE(crc, 16);
    ch.writeUInt32LE(comp.length, 20);
    ch.writeUInt32LE(raw.length, 24);
    ch.writeUInt16LE(n.length, 28);
    ch.writeUInt32LE(offset, 42);
    central.push(ch, n);
    offset += 30 + n.length + comp.length;
  }
  const cd = Buffer.concat(central);
  const end = Buffer.alloc(22);
  end.writeUInt32LE(0x06054b50, 0);
  end.writeUInt16LE(Object.keys(files).length, 8);
  end.writeUInt16LE(Object.keys(files).length, 10);
  end.writeUInt32LE(cd.length, 12);
  end.writeUInt32LE(offset, 16);
  return Buffer.concat([...locals, cd, end]);
}

export const docx = (paragraphs: string[]) =>
  zip({
    '[Content_Types].xml': '<Types/>',
    'word/document.xml': `<?xml version="1.0"?><w:document xmlns:w="w"><w:body>${paragraphs
      .map((p) => `<w:p><w:r><w:t xml:space="preserve">${p}</w:t></w:r></w:p>`)
      .join('')}</w:body></w:document>`,
  });

export const pptx = (slides: string[][]) =>
  zip(
    Object.fromEntries(
      slides.map((lines, i) => [
        `ppt/slides/slide${i + 1}.xml`,
        `<p:sld xmlns:a="a" xmlns:p="p"><p:cSld><p:spTree>${lines
          .map((l) => `<a:p><a:r><a:t>${l}</a:t></a:r></a:p>`)
          .join('')}</p:spTree></p:cSld></p:sld>`,
      ]),
    ),
  );

/** A valid one-font PDF with one page per entry. */
export function pdf(pages: string[]): Buffer {
  const objs: string[] = [];
  const kids = pages.map((_, i) => `${3 + i * 2} 0 R`).join(' ');
  objs.push('<< /Type /Catalog /Pages 2 0 R >>');
  objs.push(`<< /Type /Pages /Kids [${kids}] /Count ${pages.length} >>`);
  const fontId = 3 + pages.length * 2;
  pages.forEach((t, i) => {
    const stream = `BT /F1 12 Tf 72 720 Td (${t.replace(/[()\\]/g, '\\$&')}) Tj ET`;
    objs.push(
      `<< /Type /Page /Parent 2 0 R /MediaBox [0 0 612 792] /Contents ${4 + i * 2} 0 R /Resources << /Font << /F1 ${fontId} 0 R >> >> >>`,
    );
    objs.push(`<< /Length ${stream.length} >>\nstream\n${stream}\nendstream`);
  });
  objs.push('<< /Type /Font /Subtype /Type1 /BaseFont /Helvetica >>');
  let out = '%PDF-1.4\n';
  const offs: number[] = [];
  objs.forEach((o, i) => {
    offs.push(Buffer.byteLength(out));
    out += `${i + 1} 0 obj\n${o}\nendobj\n`;
  });
  const xref = Buffer.byteLength(out);
  out += `xref\n0 ${objs.length + 1}\n0000000000 65535 f \n${offs.map((o) => `${String(o).padStart(10, '0')} 00000 n \n`).join('')}`;
  out += `trailer\n<< /Size ${objs.length + 1} /Root 1 0 R >>\nstartxref\n${xref}\n%%EOF\n`;
  return Buffer.from(out, 'latin1');
}

const S = (d: Date | number) => Math.floor((typeof d === 'number' ? d : d.getTime()) / 1000);
const H = 3600_000;
const D = 86_400_000;

export const ORIGIN = 'https://lms.test';
export const USERNAME = 'student42';
export const PASSWORD = 'pa55-Secret!word';

type Json = Record<string, unknown>;

/**
 * An in-memory Moodle that speaks the web-service REST protocol, the token login, the public mobile config and
 * token-authenticated file downloads. Times are relative to construction, so deadlines stay "upcoming".
 */
export class FakeMoodle {
  readonly t0 = Date.now();
  tokens = new Set<string>();
  logins = 0;
  calls: Array<{ fn: string; params: URLSearchParams }> = [];
  /** Every request as sent: url + body (for leak checks). */
  wire: Array<{ url: string; body: string }> = [];
  /** Switches */
  loginMode: 'ok' | 'disabled' | 'policy' = 'ok';
  unsupported = new Set<string>();
  failing = new Map<string, 'http503' | 'exception' | 'malformed'>();
  /** Course ids whose contents call fails. */
  failContents = new Set<number>();
  invalidateTokensOnNextCall = false;
  /** Course ids for which core_course_get_updates_since reports a change. */
  updated = new Set<number>();
  private n = 0;

  courses: Json[] = [
    {
      id: 101,
      shortname: 'CS101',
      fullname: 'Data Structures',
      visible: 1,
      startdate: S(this.t0 - 30 * D),
      enddate: S(this.t0 + 90 * D),
      progress: 40,
    },
    {
      id: 102,
      shortname: 'MA201',
      fullname: 'Linear Algebra',
      visible: 1,
      startdate: S(this.t0 - 30 * D),
      enddate: 0,
    },
    {
      id: 90,
      shortname: 'HU100',
      fullname: 'Old Humanities',
      visible: 1,
      startdate: S(this.t0 - 400 * D),
      enddate: S(this.t0 - 200 * D),
      completed: true,
    },
  ];
  inprogress = [101, 102];
  contacts: Record<number, string[]> = { 101: ['Dr. Ayesha Khan'], 102: ['Dr. Bilal Ahmed'] };
  assignments: Record<number, Json[]> = {
    101: [
      {
        id: 1,
        cmid: 11,
        course: 101,
        name: 'Lab 3: Linked Lists',
        intro: '<p>Implement a <b>doubly</b> linked list.</p>',
        duedate: S(this.t0 + 30 * H),
        allowsubmissionsfromdate: S(this.t0 - 5 * D),
        cutoffdate: S(this.t0 + 54 * H),
        grade: 10,
        introattachments: [
          {
            filename: 'lab3.docx',
            filepath: '/',
            filesize: 0,
            fileurl: `${ORIGIN}/webservice/pluginfile.php/5/mod_assign/introattachment/0/lab3.docx`,
            timemodified: S(this.t0 - 5 * D),
            mimetype: 'application/vnd.openxmlformats-officedocument.wordprocessingml.document',
          },
        ],
      },
      {
        id: 2,
        cmid: 12,
        course: 101,
        name: 'Lab 2: Arrays',
        intro: '<p>Arrays.</p>',
        duedate: S(this.t0 - 2 * D),
        grade: 10,
      },
      { id: 3, cmid: 13, course: 101, name: 'Project proposal', intro: '', duedate: 0, grade: 0 },
      {
        id: 4,
        cmid: 14,
        course: 101,
        name: 'Lab 1: Setup',
        intro: '',
        duedate: S(this.t0 - 3 * D),
        grade: 10,
      },
    ],
    102: [
      {
        id: 5,
        cmid: 15,
        course: 102,
        name: 'Problem Set 4',
        intro: '<p>Eigenvalues</p>',
        duedate: S(this.t0 + 5 * D),
        grade: 20,
      },
    ],
  };
  /** assignid -> submission state */
  status: Record<
    number,
    { status: string; timemodified?: number; extension?: number; grade?: string; comments?: string }
  > = {
    1: { status: 'new' },
    2: { status: 'new' },
    3: { status: 'draft' },
    4: {
      status: 'submitted',
      timemodified: S(this.t0 - 3 * D - 3 * H),
      grade: '8.00000',
      comments: '<p>Well done</p>',
    },
    5: { status: 'new' },
  };
  quizzes: Json[] = [
    {
      id: 7,
      coursemodule: 17,
      course: 101,
      name: 'Quiz 2',
      timeopen: S(this.t0 + 2 * D),
      timeclose: S(this.t0 + 2 * D + 2 * H),
      timelimit: 1800,
      attempts: 1,
      grade: 10,
    },
  ];
  attempts: Record<number, Json[]> = { 7: [] };
  events: Json[] = [
    {
      id: 500,
      name: 'Lab 3 is due',
      modulename: 'assign',
      instance: 1,
      eventtype: 'due',
      timestart: S(this.t0 + 30 * H),
      timesort: S(this.t0 + 30 * H),
      course: { id: 101 },
    },
    {
      id: 501,
      name: 'Midterm exam (Hall B)',
      modulename: null,
      instance: 0,
      eventtype: 'course',
      timestart: S(this.t0 + 6 * D),
      timesort: S(this.t0 + 6 * D),
      course: { id: 101 },
    },
  ];
  contents: Record<number, Json[]> = {
    101: [
      {
        id: 1,
        name: 'Week 1: Introduction',
        section: 1,
        modules: [
          {
            id: 21,
            name: 'Lecture 1 slides',
            modname: 'resource',
            contents: [
              {
                type: 'file',
                filename: 'lecture1.pptx',
                filepath: '/',
                filesize: 0,
                fileurl: `${ORIGIN}/webservice/pluginfile.php/9/mod_resource/content/1/lecture1.pptx`,
                timemodified: S(this.t0 - 20 * D),
                mimetype:
                  'application/vnd.openxmlformats-officedocument.presentationml.presentation',
              },
            ],
          },
          {
            id: 22,
            name: 'Course website',
            modname: 'url',
            contents: [
              { type: 'url', filename: 'Course website', fileurl: 'https://example.org/cs101' },
            ],
          },
          {
            id: 23,
            name: 'Syllabus',
            modname: 'resource',
            contents: [
              {
                type: 'file',
                filename: 'syllabus.pdf',
                filepath: '/',
                filesize: 0,
                fileurl: `${ORIGIN}/webservice/pluginfile.php/9/mod_resource/content/1/syllabus.pdf`,
                timemodified: S(this.t0 - 25 * D),
                mimetype: 'application/pdf',
              },
            ],
          },
          {
            id: 24,
            name: 'Starter code',
            modname: 'resource',
            contents: [
              {
                type: 'file',
                filename: 'starter.zip',
                filepath: '/',
                filesize: 0,
                fileurl: `${ORIGIN}/webservice/pluginfile.php/9/mod_resource/content/1/starter.zip`,
                timemodified: S(this.t0 - 25 * D),
                mimetype: 'application/zip',
              },
            ],
          },
        ],
      },
    ],
    102: [
      {
        id: 2,
        name: 'Week 1',
        section: 1,
        modules: [
          {
            id: 41,
            name: 'Notes on matrices',
            modname: 'resource',
            contents: [
              {
                type: 'file',
                filename: 'matrices.pdf',
                filepath: '/',
                filesize: 0,
                fileurl: `${ORIGIN}/webservice/pluginfile.php/10/mod_resource/content/1/matrices.pdf`,
                timemodified: S(this.t0 - 10 * D),
                mimetype: 'application/pdf',
              },
            ],
          },
        ],
      },
    ],
  };
  forums: Json[] = [
    { id: 30, course: 101, type: 'news', name: 'Announcements', cmid: 31 },
    { id: 32, course: 101, type: 'general', name: 'Student discussion', cmid: 33 },
  ];
  discussions: Record<number, Json[]> = {
    30: [
      {
        id: 300,
        discussion: 300,
        name: 'Midterm moved',
        subject: 'Midterm moved',
        message: '<p>The midterm is now on <b>Friday</b> in Hall B.</p>',
        created: S(this.t0 - 1 * D),
        modified: S(this.t0 - 1 * D),
        userfullname: 'Dr. Ayesha Khan',
      },
    ],
    32: [
      {
        id: 320,
        discussion: 320,
        subject: 'Anyone have notes?',
        message: 'from a student',
        created: S(this.t0 - D),
        userfullname: 'Some Student',
      },
    ],
  };
  grades: Record<number, Json[]> = {
    101: [
      {
        id: 1000,
        itemname: null,
        itemtype: 'course',
        graderaw: 8,
        grademax: 100,
        gradeformatted: '8.00',
      },
      {
        id: 1001,
        itemname: 'Lab 1: Setup',
        itemtype: 'mod',
        itemmodule: 'assign',
        iteminstance: 4,
        cmid: 14,
        graderaw: 8,
        grademax: 10,
        gradeformatted: '8.00',
        percentageformatted: '80.00 %',
        feedback: '<p>Well done</p>',
        gradedategraded: S(this.t0 - D),
      },
      {
        id: 1002,
        itemname: 'Lab 2: Arrays',
        itemtype: 'mod',
        itemmodule: 'assign',
        graderaw: null,
        grademax: 10,
        gradeformatted: '-',
      },
      {
        id: 1003,
        itemname: 'Midterm',
        itemtype: 'manual',
        graderaw: 55,
        grademax: 100,
        gradeformatted: '55.00',
        gradeishidden: true,
      },
    ],
    102: [],
  };
  files = new Map<string, { data: Buffer; mime: string }>();

  constructor() {
    this.file(
      '/5/mod_assign/introattachment/0/lab3.docx',
      docx([
        'Lab 3 instructions',
        'Implement insert, delete and reverse.',
        'Submit a single .zip file.',
      ]),
      'application/vnd.openxmlformats-officedocument.wordprocessingml.document',
    );
    this.file(
      '/9/mod_resource/content/1/lecture1.pptx',
      pptx([
        ['Lecture 1', 'What is a data structure?'],
        ['Big-O notation', 'O(n) means linear time'],
      ]),
      'application/vnd.openxmlformats-officedocument.presentationml.presentation',
    );
    this.file(
      '/9/mod_resource/content/1/syllabus.pdf',
      pdf([
        'CS101 Syllabus. Grading: labs 30 percent, midterm 30 percent, final 40 percent.',
        'Late policy: 10 percent per day.',
      ]),
      'application/pdf',
    );
    this.file(
      '/9/mod_resource/content/1/starter.zip',
      zip({ 'main.py': 'print(1)' }),
      'application/zip',
    );
    this.file(
      '/10/mod_resource/content/1/matrices.pdf',
      pdf(['Matrices and determinants.']),
      'application/pdf',
    );
  }

  file(path: string, data: Buffer, mime: string) {
    this.files.set(path, { data, mime });
    // keep the listed size consistent with the bytes
    const fix = (f: Json) => {
      if (typeof f.fileurl === 'string' && f.fileurl.endsWith(path)) f.filesize = data.length;
    };
    for (const list of Object.values(this.assignments))
      for (const a of list) ((a.introattachments as Json[]) ?? []).forEach(fix);
    for (const secs of Object.values(this.contents))
      for (const s of secs)
        for (const m of (s.modules as Json[]) ?? []) ((m.contents as Json[]) ?? []).forEach(fix);
  }

  get functions() {
    return [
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
      'gradereport_user_get_grade_items',
    ].filter((f) => !this.unsupported.has(f));
  }

  fetch: typeof fetch = async (input, init) => {
    const url = new URL(String(input));
    const body =
      typeof init?.body === 'string'
        ? init.body
        : init?.body instanceof URLSearchParams
          ? init.body.toString()
          : '';
    this.wire.push({ url: url.toString(), body });
    const json = (v: unknown, status = 200) => Response.json(v, { status });
    if (url.pathname === '/lib/ajax/service-nologin.php')
      return json([
        {
          error: false,
          data: {
            enablewebservices: this.loginMode === 'disabled' ? 0 : 1,
            enablemobilewebservice: this.loginMode === 'disabled' ? 0 : 1,
            typeoflogin: 1,
            maintenanceenabled: 0,
          },
        },
      ]);
    const form = new URLSearchParams(body);
    if (url.pathname === '/login/token.php') {
      this.logins++;
      if (this.loginMode === 'disabled')
        return json({
          error: 'Web services must be enabled in Advanced features.',
          errorcode: 'enablewsdescription',
        });
      if (
        form.get('username') !== USERNAME ||
        form.get('password') !== PASSWORD ||
        form.get('service') !== 'moodle_mobile_app'
      )
        return json({ error: 'Invalid login, please try again', errorcode: 'invalidlogin' });
      const token = `tok${++this.n}${'a'.repeat(28)}`;
      this.tokens.add(token);
      return json({ token, privatetoken: 'p'.repeat(64) });
    }
    if (url.pathname.startsWith('/webservice/pluginfile.php/')) {
      if (!this.tokens.has(form.get('token') ?? ''))
        return json({ error: 'Invalid token', errorcode: 'invalidtoken' }, 403);
      const f = this.files.get(url.pathname.slice('/webservice/pluginfile.php'.length));
      if (!f) return json({ error: 'not found', errorcode: 'filenotfound' }, 404);
      return new Response(new Uint8Array(f.data), {
        status: 200,
        headers: { 'content-type': f.mime, 'content-length': String(f.data.length) },
      });
    }
    if (url.pathname !== '/webservice/rest/server.php') return json({ error: 'nope' }, 404);
    const fn = form.get('wsfunction') ?? '';
    if (this.invalidateTokensOnNextCall) {
      this.invalidateTokensOnNextCall = false;
      this.tokens.clear();
    }
    if (!this.tokens.has(form.get('wstoken') ?? ''))
      return json({
        exception: 'moodle_exception',
        errorcode: 'invalidtoken',
        message: 'Invalid token - token not found',
      });
    if (this.loginMode === 'policy')
      return json({
        exception: 'moodle_exception',
        errorcode: 'sitepolicynotagreed',
        message: 'You must agree to the site policy',
      });
    this.calls.push({ fn, params: form });
    if (!this.functions.includes(fn))
      return json({
        exception: 'webservice_access_exception',
        errorcode: 'accessexception',
        message: 'Access control exception',
      });
    const fail = this.failing.get(fn);
    if (fail === 'http503') return new Response('down', { status: 503 });
    if (fail === 'exception')
      return json({
        exception: 'moodle_exception',
        errorcode: 'servererror',
        message: 'Something broke',
      });
    if (fail === 'malformed') return json({ unexpected: true });
    return json(this.answer(fn, form));
  };

  private ids(form: URLSearchParams, key: string): number[] {
    return [...form.entries()].filter(([k]) => k.startsWith(`${key}[`)).map(([, v]) => Number(v));
  }

  private answer(fn: string, f: URLSearchParams): unknown {
    const num = (k: string) => Number(f.get(k));
    switch (fn) {
      case 'core_webservice_get_site_info':
        return {
          sitename: 'Fake LMS',
          siteurl: ORIGIN,
          userid: 42,
          username: USERNAME,
          fullname: 'Student Name',
          release: '4.1.2 (Build: 20230313)',
          version: '2022112802',
          functions: this.functions.map((name) => ({ name, version: '1' })),
        };
      case 'core_enrol_get_users_courses':
        return this.courses;
      case 'core_course_get_enrolled_courses_by_timeline_classification':
        return {
          courses:
            f.get('classification') === 'inprogress' ? this.inprogress.map((id) => ({ id })) : [],
          nextoffset: 0,
        };
      case 'core_course_get_courses_by_field':
        return {
          courses: (f.get('value') ?? '')
            .split(',')
            .map(Number)
            .map((id) => ({
              id,
              contacts: (this.contacts[id] ?? []).map((fullname) => ({ id: 1, fullname })),
            })),
        };
      case 'core_course_get_contents': {
        const id = num('courseid');
        if (this.failContents.has(id))
          return {
            exception: 'moodle_exception',
            errorcode: 'servererror',
            message: 'contents failed',
          };
        return this.contents[id] ?? [];
      }
      case 'core_course_get_updates_since':
        return {
          instances: this.updated.has(num('courseid'))
            ? [{ contextlevel: 'module', id: 1, updates: [{ name: 'configuration' }] }]
            : [],
          warnings: [],
        };
      case 'mod_assign_get_assignments':
        return {
          courses: this.ids(f, 'courseids').map((id) => ({
            id,
            assignments: this.assignments[id] ?? [],
          })),
          warnings: [],
        };
      case 'mod_assign_get_submission_status': {
        const st = this.status[num('assignid')] ?? { status: 'new' };
        return {
          lastattempt: {
            submission: { status: st.status, timemodified: st.timemodified ?? 0 },
            submissionsenabled: true,
            gradingstatus: st.grade ? 'graded' : 'notgraded',
            extensionduedate: st.extension ?? null,
          },
          ...(st.grade
            ? {
                feedback: {
                  grade: { grade: st.grade, timemodified: S(this.t0 - D) },
                  gradefordisplay: `${Number(st.grade).toFixed(2)} / 10.00`,
                  gradeddate: S(this.t0 - D),
                  plugins: [
                    {
                      type: 'comments',
                      name: 'Feedback comments',
                      editorfields: [{ name: 'comments', text: st.comments ?? '', format: 1 }],
                    },
                  ],
                },
              }
            : {}),
        };
      }
      case 'mod_quiz_get_quizzes_by_courses':
        return {
          quizzes: this.quizzes.filter((q) =>
            this.ids(f, 'courseids').includes(q.course as number),
          ),
          warnings: [],
        };
      case 'mod_quiz_get_user_attempts':
        return { attempts: this.attempts[num('quizid')] ?? [], warnings: [] };
      case 'mod_quiz_get_user_best_grade':
        return { hasgrade: true, grade: 7 };
      case 'core_calendar_get_action_events_by_timesort':
        return {
          events: this.events.filter((e) => (e.timesort as number) >= num('timesortfrom')),
          firstid: 0,
          lastid: 0,
        };
      case 'mod_forum_get_forums_by_courses':
        return this.forums.filter((x) => this.ids(f, 'courseids').includes(x.course as number));
      case 'mod_forum_get_forum_discussions':
        return { discussions: this.discussions[num('forumid')] ?? [], warnings: [] };
      case 'gradereport_user_get_grade_items':
        return {
          usergrades: [
            {
              courseid: num('courseid'),
              userid: 42,
              gradeitems: this.grades[num('courseid')] ?? [],
            },
          ],
          warnings: [],
        };
    }
    return { exception: 'moodle_exception', errorcode: 'unknown', message: fn };
  }
}
