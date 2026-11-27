import { pino, type Logger } from 'pino';

export type { Logger };

/** Keys that must never reach logs. Matches at the top level and one level deep. */
const SENSITIVE = [
  'authorization',
  'cookie',
  'set-cookie',
  'password',
  'token',
  'accessToken',
  'refreshToken',
  'apiKey',
  'secret',
  'signature',
  'body',
  'html',
  'rawEmail',
  'bodyText',
];
export const REDACT_PATHS = SENSITIVE.flatMap((k) => [
  k,
  `*.${k}`,
  `headers.${k}`,
  `req.headers.${k}`,
]);

export function createLogger(opts: {
  service: string;
  level?: string;
  destination?: NodeJS.WritableStream;
}): Logger {
  return pino(
    {
      level: opts.level ?? 'info',
      base: { service: opts.service },
      redact: { paths: REDACT_PATHS, censor: '[REDACTED]' },
      timestamp: pino.stdTimeFunctions.isoTime,
    },
    opts.destination,
  );
}
