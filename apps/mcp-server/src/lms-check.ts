/**
 * LMS diagnostic: is the LMS reachable, are web services / mobile services on, do the configured credentials work,
 * which Moodle version is it and which functions can Alfred use. Prints no credential, token or academic data.
 *
 *   in the mcp-server container:  node dist/lms-check.js
 *   locally:                      LMS_USERNAME=... LMS_PASSWORD=... pnpm lms:check
 */
import { lmsEnv, parseEnv } from '@alfred/config';
import { diagnose, MoodleClient } from '@alfred/integrations/moodle';
import { lmsAuth } from './lms-setup.js';

const e = parseEnv(lmsEnv, { ...process.env, LMS_ENABLED: 'true' });
const d = await diagnose(
  new MoodleClient({ baseUrl: e.LMS_BASE_URL, auth: lmsAuth(e), retries: 1 }),
);
console.log(JSON.stringify(d, null, 2));
const hint: Record<string, string> = {
  invalid_login:
    'The LMS rejected the username or password. Use the same credentials as the LMS web login.',
  invalid_token: 'LMS_TOKEN is invalid or expired.',
  webservices_disabled: 'Web services are disabled on this LMS; the integration cannot work.',
  service_unavailable: 'The Moodle mobile app service is not available for this account or site.',
  action_required:
    'Sign in to the LMS in a browser once and complete what it asks (e.g. accept the site policy).',
  unavailable: 'The LMS did not answer; check the network or try again later.',
};
if (d.auth !== 'ok') console.error(`\n${hint[d.auth] ?? 'Sign-in failed.'}`);
else if (d.unavailableFeatures.length)
  console.error(`\nWorks, but this LMS does not offer: ${d.unavailableFeatures.join('; ')}`);
else console.error('\nAll good: sign-in works and every function Alfred uses is available.');
process.exit(d.auth === 'ok' ? 0 : 1);
