import { baseEnv, cliRunnerEnv, parseEnv } from '@alfred/config';
import { createLogger } from '@alfred/observability';
import { createRunnerServer } from './server.js';

const env = parseEnv(baseEnv.extend(cliRunnerEnv.shape));
const log = createLogger({ service: 'cli-runner', level: env.LOG_LEVEL });

// Credentials are read once and removed from this process's environment so nothing spawned inherits them by accident.
const credentials = { GH_TOKEN: env.GH_TOKEN };
delete process.env.GH_TOKEN;
delete process.env.CLI_RUNNER_TOKEN;

const server = createRunnerServer({
  token: env.CLI_RUNNER_TOKEN,
  credentials,
  allowWrites: env.CLI_ALLOW_WRITES,
  concurrency: env.CLI_RUNNER_CONCURRENCY,
  log,
});
server.listen(env.CLI_RUNNER_PORT, '0.0.0.0', () =>
  log.info(
    { port: env.CLI_RUNNER_PORT, github: Boolean(env.GH_TOKEN), writes: env.CLI_ALLOW_WRITES },
    'cli runner listening (private network only)',
  ),
);
for (const s of ['SIGTERM', 'SIGINT'] as const)
  process.once(s, () => server.close(() => process.exit(0)));
