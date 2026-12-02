-- What finding tools costs today, from the records Alfred already keeps. Read-only; prints counts only, no message
-- text. Last 7 days (change `days` below). Feed this file to psql in the postgres container on the server
-- (docs/TOOL_SELECTION.md section 5).
\set days 7
\pset footer off
BEGIN TRANSACTION READ ONLY;

\echo
\echo '1. Runs and model calls'
SELECT count(*) AS runs,
       count(*) FILTER (WHERE status = 'SUCCEEDED') AS succeeded,
       round(avg(iterations), 2) AS "model calls per run",
       round(avg("inputTokens")) AS "input tokens per run",
       round(avg("outputTokens")) AS "output tokens per run",
       percentile_cont(0.5) WITHIN GROUP (ORDER BY extract(epoch FROM "finishedAt" - "createdAt"))::numeric(10, 1) AS "p50 seconds",
       percentile_cont(0.95) WITHIN GROUP (ORDER BY extract(epoch FROM "finishedAt" - "createdAt"))::numeric(10, 1) AS "p95 seconds"
FROM agent_runs WHERE "createdAt" > now() - make_interval(days => :days);

\echo '2. Discovery and calls to tools that were not offered'
SELECT count(DISTINCT "taskId") FILTER (WHERE type = 'agent.llm') AS "runs with a model call",
       count(*) FILTER (WHERE type = 'agent.tool.requested' AND data->>'tool' = 'use_tools') AS "use_tools calls",
       count(DISTINCT "taskId") FILTER (WHERE type = 'agent.tool.requested' AND data->>'tool' = 'use_tools') AS "runs that used it",
       count(*) FILTER (WHERE type = 'agent.tool.denied' AND data->>'reason' LIKE '%was not loaded%') AS "called unloaded",
       count(*) FILTER (WHERE type = 'agent.llm.failed' AND data->>'message' LIKE '%not in request.tools%') AS "rejected by provider"
FROM task_events WHERE at > now() - make_interval(days => :days) AND type LIKE 'agent.%';

\echo '3. The model calls that asked for use_tools, against all other calls'
-- the nth model call recorded for a task is the nth reply of its run
WITH calls AS (
  SELECT t."runId" AS run, e.data, row_number() OVER (PARTITION BY e."taskId" ORDER BY e.id) AS n
  FROM task_events e JOIN tasks t ON t.id = e."taskId"
  WHERE e.type = 'agent.llm' AND e.at > now() - make_interval(days => :days)),
replies AS (
  SELECT "runId" AS run, row_number() OVER (PARTITION BY "runId" ORDER BY seq) AS n,
         coalesce("toolCalls" @> '[{"name": "use_tools"}]', false) AS discovery
  FROM run_messages WHERE role = 'assistant')
SELECT CASE WHEN r.discovery THEN 'asked for use_tools' ELSE 'other' END AS call,
       count(*) AS calls,
       sum((data->>'inputTokens')::int) AS "input tokens",
       sum((data->>'outputTokens')::int) AS "output tokens",
       sum((data->>'neurons')::int) AS neurons,
       sum((data->>'cachedInputTokens')::int) AS "cached input",
       round(sum((data->>'waitedMs')::int) / 1000.0, 1) AS "seconds waited on limits"
FROM calls c LEFT JOIN replies r USING (run, n) GROUP BY 1 ORDER BY 1;

\echo '4. The same tool asked for again later in a conversation'
WITH asked AS (
  SELECT r."conversationId", r.id AS run, n.name
  FROM agent_runs r
  JOIN run_messages m ON m."runId" = r.id AND m.role = 'assistant' AND jsonb_typeof(m."toolCalls") = 'array'
  CROSS JOIN LATERAL jsonb_array_elements(m."toolCalls") t(call)
  CROSS JOIN LATERAL jsonb_array_elements_text(
    CASE WHEN t.call->>'name' = 'use_tools' AND (t.call->>'arguments') IS JSON OBJECT
          AND jsonb_typeof((t.call->>'arguments')::jsonb->'names') = 'array'
         THEN (t.call->>'arguments')::jsonb->'names' ELSE '[]'::jsonb END) n(name)
  WHERE r."createdAt" > now() - make_interval(days => :days) AND r."conversationId" IS NOT NULL),
per AS (SELECT "conversationId", name, count(DISTINCT run) AS runs FROM asked GROUP BY 1, 2)
SELECT coalesce(sum(runs), 0) AS "tool loads (tool x run)",
       coalesce(sum(runs - 1), 0) AS "of them repeats in the same conversation" FROM per;

\echo '5. Conversation cache: runs that called a tool with and without discovery first'
WITH per AS (
  SELECT "taskId",
         bool_or(data->>'tool' = 'use_tools') AS discovered,
         bool_or(data->>'tool' NOT IN ('use_tools', 'find_tools', 'util_calculate')) AS used
  FROM task_events WHERE type = 'agent.tool.requested' AND at > now() - make_interval(days => :days)
  GROUP BY 1)
SELECT count(*) FILTER (WHERE used) AS "runs that called a tool",
       count(*) FILTER (WHERE used AND NOT discovered) AS "without discovery (cached or already offered)"
FROM per;

\echo '6. Most requested tools'
SELECT data->>'tool' AS tool, count(*) AS requests
FROM task_events WHERE type = 'agent.tool.requested' AND at > now() - make_interval(days => :days)
GROUP BY 1 ORDER BY 2 DESC LIMIT 15;
COMMIT;
