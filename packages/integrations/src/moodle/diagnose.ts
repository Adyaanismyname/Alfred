import { MoodleError, READ_FUNCTIONS, type MoodleClient, type MoodleFunction } from './client.js';
import { UserCourses } from './schemas.js';

/** What each function is needed for. `required` functions make the whole integration unusable when missing. */
export const FUNCTION_FEATURES: Record<MoodleFunction, { feature: string; required?: boolean }> = {
  core_webservice_get_site_info: { feature: 'sign-in check', required: true },
  core_enrol_get_users_courses: { feature: 'course list', required: true },
  core_course_get_enrolled_courses_by_timeline_classification: {
    feature: 'current vs past courses (falls back to course dates)',
  },
  core_course_get_courses_by_field: { feature: 'teacher names' },
  core_course_get_contents: { feature: 'course materials' },
  core_course_get_updates_since: {
    feature: 'incremental material sync (falls back to full reads)',
  },
  mod_assign_get_assignments: { feature: 'assignments' },
  mod_assign_get_submission_status: { feature: 'submission status and feedback' },
  mod_quiz_get_quizzes_by_courses: { feature: 'quizzes' },
  mod_quiz_get_user_attempts: { feature: 'quiz attempt status' },
  mod_quiz_get_user_best_grade: { feature: 'quiz grades' },
  core_calendar_get_action_events_by_timesort: { feature: 'calendar deadlines' },
  mod_forum_get_forums_by_courses: { feature: 'announcements' },
  mod_forum_get_forum_discussions: { feature: 'announcements (Moodle 3.7+)' },
  mod_forum_get_forum_discussions_paginated: { feature: 'announcements (older Moodle)' },
  gradereport_user_get_grade_items: { feature: 'grades' },
};

export interface Diagnosis {
  baseUrl: string;
  reachable: boolean;
  webServices: boolean | null;
  mobileService: boolean | null;
  maintenance: boolean | null;
  auth: 'ok' | MoodleError['code'] | 'unknown_error';
  authMessage?: string;
  site?: { name: string; release: string | null };
  /** true/false per allowlisted function; null when the site does not list its functions. */
  functions: Partial<Record<MoodleFunction, boolean | null>>;
  unavailableFeatures: string[];
  /** How many courses the account can see (a count only; no course data). */
  coursesVisible?: number;
}

/**
 * Checks connectivity, web-service availability, sign-in and the functions this integration needs. The result
 * contains no credential, token, name or academic content, so it is safe to print.
 */
export async function diagnose(client: MoodleClient): Promise<Diagnosis> {
  const d: Diagnosis = {
    baseUrl: client.origin,
    reachable: false,
    webServices: null,
    mobileService: null,
    maintenance: null,
    auth: 'unknown_error',
    functions: {},
    unavailableFeatures: [],
  };
  try {
    const pc = await client.publicConfig();
    d.reachable = true;
    if (pc) {
      d.webServices = pc.enablewebservices === 1;
      d.mobileService = pc.enablemobilewebservice === 1;
      d.maintenance = pc.maintenanceenabled === 1;
    }
  } catch {
    d.reachable = false;
  }
  try {
    const site = await client.siteInfo();
    d.reachable = true;
    d.auth = 'ok';
    d.site = { name: site.sitename, release: site.release ?? null };
    const listed = new Set((site.functions ?? []).map((f) => f.name));
    for (const fn of READ_FUNCTIONS) d.functions[fn] = listed.size ? listed.has(fn) : null;
    const forumOk =
      listed.size === 0 ||
      listed.has('mod_forum_get_forum_discussions') ||
      listed.has('mod_forum_get_forum_discussions_paginated');
    for (const fn of READ_FUNCTIONS) {
      if (d.functions[fn] !== false) continue;
      if (fn.startsWith('mod_forum_get_forum_discussions') && forumOk) continue;
      d.unavailableFeatures.push(FUNCTION_FEATURES[fn].feature);
    }
    if (client.supports('core_enrol_get_users_courses'))
      d.coursesVisible = (
        await client.call(
          'core_enrol_get_users_courses',
          { userid: site.userid, returnusercount: 0 },
          UserCourses,
        )
      ).length;
  } catch (e) {
    if (e instanceof MoodleError) {
      d.auth = e.code;
      d.authMessage = e.message;
      if (e.code !== 'unavailable') d.reachable = true;
    }
  }
  return d;
}
