import { z } from 'zod';

/**
 * Response shapes of the Moodle web-service functions Alfred calls. Only the fields we use are declared (the rest
 * is stripped), and almost everything is optional because Moodle versions differ. Unix seconds; 0 = not set.
 */
const n = z.number();
const opt = <T extends z.ZodType>(t: T) => t.nullish();
/** Moodle sends booleans as true/false or 0/1 depending on version and function. */
const flag = z.union([z.boolean(), z.number()]).transform(Boolean);
const text = z
  .string()
  .nullish()
  .transform((s) => s ?? '');

export const MoodleFile = z.object({
  filename: text,
  filepath: opt(z.string()),
  filesize: opt(n),
  fileurl: opt(z.string()),
  timemodified: opt(n),
  mimetype: opt(z.string()),
});
export type MoodleFile = z.infer<typeof MoodleFile>;

export const SiteInfo = z.object({
  sitename: text,
  siteurl: z.string(),
  userid: n,
  release: opt(z.string()),
  version: opt(z.string()),
  functions: z.array(z.object({ name: z.string() })).nullish(),
});
export type SiteInfo = z.infer<typeof SiteInfo>;

export const PublicConfig = z
  .array(
    z.object({
      error: z.boolean(),
      data: z
        .object({
          enablewebservices: opt(n),
          enablemobilewebservice: opt(n),
          typeoflogin: opt(n),
          maintenanceenabled: opt(n),
          sitename: opt(z.string()),
        })
        .nullish(),
    }),
  )
  .min(1);

export const UserCourse = z.object({
  id: n,
  shortname: text,
  fullname: text,
  visible: opt(n),
  hidden: opt(flag),
  startdate: opt(n),
  enddate: opt(n),
  progress: opt(n),
  completed: opt(flag),
});
export const UserCourses = z.array(UserCourse);
export type UserCourse = z.infer<typeof UserCourse>;

export const TimelineCourses = z.object({
  courses: z.array(z.object({ id: n })),
  nextoffset: opt(n),
});

export const CoursesByField = z.object({
  courses: z.array(
    z.object({
      id: n,
      contacts: z.array(z.object({ fullname: text })).nullish(),
    }),
  ),
});

export const CourseContents = z.array(
  z.object({
    id: n,
    name: text,
    section: opt(n),
    uservisible: opt(flag),
    modules: z
      .array(
        z.object({
          id: n,
          name: text,
          modname: z.string(),
          instance: opt(n),
          url: opt(z.string()),
          uservisible: opt(flag),
          contents: z
            .array(MoodleFile.extend({ type: z.string(), fileurl: opt(z.string()) }))
            .nullish(),
        }),
      )
      .nullish(),
  }),
);

export const UpdatesSince = z.object({
  instances: z.array(z.object({ contextlevel: z.string(), id: n })).nullish(),
});

export const Assignments = z.object({
  courses: z.array(
    z.object({
      id: n,
      assignments: z.array(
        z.object({
          id: n,
          cmid: n,
          course: n,
          name: text,
          intro: opt(z.string()),
          introattachments: z.array(MoodleFile).nullish(),
          duedate: opt(n),
          allowsubmissionsfromdate: opt(n),
          cutoffdate: opt(n),
          timemodified: opt(n),
          grade: opt(n),
          nosubmissions: opt(flag),
        }),
      ),
    }),
  ),
});
export type Assignment = z.infer<typeof Assignments>['courses'][number]['assignments'][number];

const Submission = z.object({ status: z.string(), timemodified: opt(n) }).nullish();
export const SubmissionStatus = z.object({
  lastattempt: z
    .object({
      submission: Submission,
      teamsubmission: Submission,
      submissionsenabled: opt(flag),
      graded: opt(flag),
      gradingstatus: opt(z.string()),
      extensionduedate: opt(n),
    })
    .nullish(),
  feedback: z
    .object({
      grade: z.object({ grade: opt(z.union([z.string(), n])), timemodified: opt(n) }).nullish(),
      gradefordisplay: opt(z.string()),
      gradeddate: opt(n),
      plugins: z
        .array(
          z.object({
            type: z.string(),
            editorfields: z.array(z.object({ text: text })).nullish(),
            fileareas: z.array(z.object({ files: z.array(MoodleFile).nullish() })).nullish(),
          }),
        )
        .nullish(),
    })
    .nullish(),
});
export type SubmissionStatus = z.infer<typeof SubmissionStatus>;

export const Quizzes = z.object({
  quizzes: z.array(
    z.object({
      id: n,
      coursemodule: n,
      course: n,
      name: text,
      intro: opt(z.string()),
      timeopen: opt(n),
      timeclose: opt(n),
      timelimit: opt(n),
      attempts: opt(n),
      grade: opt(n),
      timemodified: opt(n),
    }),
  ),
});
export type Quiz = z.infer<typeof Quizzes>['quizzes'][number];

export const QuizAttempts = z.object({
  attempts: z.array(
    z.object({
      attempt: opt(n),
      state: z.string(),
      timestart: opt(n),
      timefinish: opt(n),
      sumgrades: opt(n),
    }),
  ),
});
export const BestGrade = z.object({ hasgrade: flag, grade: opt(n) });

export const ActionEvents = z.object({
  events: z.array(
    z.object({
      id: n,
      name: text,
      modulename: opt(z.string()),
      instance: opt(n),
      eventtype: text,
      timestart: n,
      timesort: opt(n),
      course: z.object({ id: n }).nullish(),
    }),
  ),
});

export const Forums = z.array(
  z.object({ id: n, course: n, type: z.string(), name: text, cmid: opt(n) }),
);
export const Discussions = z.object({
  discussions: z.array(
    z.object({
      id: opt(n),
      discussion: n,
      name: opt(z.string()),
      subject: opt(z.string()),
      message: opt(z.string()),
      created: opt(n),
      modified: opt(n),
      timemodified: opt(n),
      userfullname: opt(z.string()),
      attachments: z.union([z.array(MoodleFile), z.boolean(), z.number()]).nullish(),
    }),
  ),
});

export const GradeItems = z.object({
  usergrades: z.array(
    z.object({
      courseid: n,
      gradeitems: z.array(
        z.object({
          id: n,
          itemname: opt(z.string()),
          itemtype: z.string(),
          itemmodule: opt(z.string()),
          iteminstance: opt(n),
          cmid: opt(n),
          graderaw: opt(n),
          gradeformatted: opt(z.string()),
          grademin: opt(n),
          grademax: opt(n),
          percentageformatted: opt(z.string()),
          feedback: opt(z.string()),
          gradeishidden: opt(flag),
          gradedategraded: opt(n),
        }),
      ),
    }),
  ),
});
