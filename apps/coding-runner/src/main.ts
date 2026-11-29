import { mkdirSync } from 'node:fs';
import { join } from 'node:path';
import { query } from '@anthropic-ai/claude-agent-sdk';
import { baseEnv, codingRunnerEnv, parseEnv } from '@alfred/config';
import { createLogger } from '@alfred/observability';
import { listGitHubRepos } from './repos.js';
import { createCodingRunnerServer } from './server.js';
import { Workspaces } from './workspace.js';

// Parsed separately: `.shape` would drop the credential checks (refinements).
const env = { ...parseEnv(baseEnv), ...parseEnv(codingRunnerEnv) };
const log = createLogger({ service: 'coding-runner', level: env.LOG_LEVEL });

const root = env.CODING_WORKDIR;
const sessionsRoot = join(root, 'claude');
for (const d of ['home', 'claude', 'tasks', 'repos', 'meta'])
  mkdirSync(join(root, d), { recursive: true });
// Claude Code gets exactly this environment: its own credential, a home and config dir in the workspace volume, and
// (optionally) a read-only GitHub token for gh. Never the runner token, never anything Alfred holds.
const claudeEnv: Record<string, string | undefined> = {
  PATH: process.env.PATH,
  HOME: join(root, 'home'),
  CLAUDE_CONFIG_DIR: sessionsRoot,
  LANG: 'C.UTF-8',
  CI: 'true',
  DISABLE_AUTOUPDATER: '1',
  CLAUDE_CODE_DISABLE_NONESSENTIAL_TRAFFIC: '1',
  CLAUDE_AGENT_SDK_CLIENT_APP: 'alfred-coding-runner/0.1',
  ...(env.ANTHROPIC_API_KEY
    ? { ANTHROPIC_API_KEY: env.ANTHROPIC_API_KEY }
    : { CLAUDE_CODE_OAUTH_TOKEN: env.CLAUDE_CODE_OAUTH_TOKEN }),
  ...(env.CODING_GITHUB_READ_TOKEN ? { GH_TOKEN: env.CODING_GITHUB_READ_TOKEN } : {}),
};
for (const k of [
  'ANTHROPIC_API_KEY',
  'CLAUDE_CODE_OAUTH_TOKEN',
  'CODING_GITHUB_READ_TOKEN',
  'CODING_RUNNER_TOKEN',
])
  delete process.env[k];

const readToken = env.CODING_GITHUB_READ_TOKEN;
const server = createCodingRunnerServer({
  token: env.CODING_RUNNER_TOKEN,
  workspaces: new Workspaces({
    root,
    remote: (repo) => `https://github.com/${repo}.git`,
    readToken: env.CODING_GITHUB_READ_TOKEN,
    maxDiskMb: env.CODING_DISK_MB,
  }),
  query,
  claudeEnv,
  sessionsRoot,
  model: env.CODING_MODEL,
  concurrency: env.CODING_CONCURRENCY,
  workspaceDays: env.CODING_WORKSPACE_DAYS,
  log,
  listRepos: readToken ? () => listGitHubRepos(readToken) : undefined,
});
server.listen(env.CODING_RUNNER_PORT, '0.0.0.0', () =>
  log.info(
    {
      port: env.CODING_RUNNER_PORT,
      auth: env.ANTHROPIC_API_KEY ? 'api_key' : 'subscription_token',
      githubRead: Boolean(env.CODING_GITHUB_READ_TOKEN),
    },
    'coding runner listening (private network only)',
  ),
);
for (const s of ['SIGTERM', 'SIGINT'] as const)
  process.once(s, () => {
    server.closeAllConnections(); // open turns end; their callers record them as interrupted
    server.close(() => process.exit(0));
  });
