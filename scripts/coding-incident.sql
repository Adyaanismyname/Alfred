-- What happened around a coding task, from Alfred's own records. Read-only. Prints models, tool calls (arguments cut
-- at 300 characters), whether a name appeared in what the model was given, and times. No chat messages or secrets.
-- Feed it to psql in the postgres container; change the repository with: psql ... -v repo=owner-name/repo-name
\if :{?repo}
\else
  \set repo 'your/repo'
\endif
\pset footer off
BEGIN TRANSACTION READ ONLY;

\echo
\echo '1. Coding tasks on that repository'
SELECT id, repo, status, "createdAt", "finishedAt", "lastError", split_part("idempotencyKey", ':', 1) AS run
FROM coding_tasks WHERE repo = :'repo' ORDER BY "createdAt";

\echo '2. The runs that created them: which model answered each call, in order'
WITH wanted AS (SELECT split_part("idempotencyKey", ':', 1) AS run FROM coding_tasks WHERE repo = :'repo')
SELECT u."runId" AS run, u.at, u.provider, u.model, u."inputTokens", u."outputTokens"
FROM model_usage u JOIN wanted w ON w.run = u."runId"::text ORDER BY u.at;

\echo '3. Exactly what the model asked for, in order'
WITH wanted AS (SELECT split_part("idempotencyKey", ':', 1) AS run FROM coding_tasks WHERE repo = :'repo')
SELECT m."runId" AS run, m.seq, c->>'name' AS tool, left(c->>'arguments', 300) AS arguments
FROM run_messages m JOIN wanted w ON w.run = m."runId"::text
CROSS JOIN LATERAL jsonb_array_elements(CASE WHEN jsonb_typeof(m."toolCalls") = 'array' THEN m."toolCalls" ELSE '[]' END) c
ORDER BY 1, 2;

\echo '4. Events of those runs: tools offered and loaded, provider switches, refusals'
WITH wanted AS (SELECT split_part("idempotencyKey", ':', 1) AS run FROM coding_tasks WHERE repo = :'repo')
SELECT e.at, e.type,
       left((CASE WHEN e.type = 'agent.llm'
                  THEN jsonb_build_object('provider', e.data->'provider', 'model', e.data->'model',
                         'offeredTools', e.data->'offeredTools', 'discovery', e.data->'discovery', 'switches', e.data->'switches')
                  ELSE e.data::jsonb END)::text, 300) AS data
FROM task_events e JOIN tasks t ON t.id = e."taskId" JOIN wanted w ON w.run = t."runId"::text
WHERE e.type LIKE 'agent.%' ORDER BY e.id;

\echo '5. Was the name in anything the model was given before it first used it? (counts per source, no text)'
WITH wanted AS (SELECT split_part("idempotencyKey", ':', 1) AS run FROM coding_tasks WHERE repo = :'repo')
SELECT 'run ' || m.role AS source, count(*) AS messages,
       count(*) FILTER (WHERE strpos(lower(coalesce(m.content, '')), lower(:'repo')) > 0) AS "containing it",
       count(*) FILTER (WHERE strpos(m.content, 'coding_status') > 0) AS "naming coding_status"
FROM run_messages m JOIN wanted w ON w.run = m."runId"::text
WHERE m.seq < (SELECT min(a.seq) FROM run_messages a
               WHERE a."runId" = m."runId" AND a.role = 'assistant' AND a."toolCalls" @> '[{"name": "coding_start"}]')
GROUP BY m.role
UNION ALL
SELECT 'conversation before the task, ' || msg.role::text, count(*),
       count(*) FILTER (WHERE strpos(lower(msg.content), lower(:'repo')) > 0), 0
FROM coding_tasks c
JOIN agent_runs r ON r.id::text = split_part(c."idempotencyKey", ':', 1)
JOIN messages msg ON msg."conversationId" = r."conversationId" AND msg."createdAt" < c."createdAt"
WHERE c.repo = :'repo' GROUP BY msg.role;

\echo '6. Order of events: task, notice, reply'
WITH c AS (SELECT *, split_part("idempotencyKey", ':', 1) AS run FROM coding_tasks WHERE repo = :'repo')
SELECT "createdAt" AS at, 'task created' AS what FROM c
UNION ALL SELECT "finishedAt", 'task ' || status FROM c
UNION ALL SELECT n."createdAt", 'notice written' FROM notifications n JOIN c ON n.data->>'codingTaskId' = c.id::text
UNION ALL SELECT o."createdAt", 'notice queued' FROM channel_outbound o
  JOIN notifications n ON split_part(o."dedupeKey", '#', 1) = 'notif:' || n.id::text
  JOIN c ON n.data->>'codingTaskId' = c.id::text
UNION ALL SELECT o."sentAt", 'notice sent' FROM channel_outbound o
  JOIN notifications n ON split_part(o."dedupeKey", '#', 1) = 'notif:' || n.id::text
  JOIN c ON n.data->>'codingTaskId' = c.id::text
UNION ALL SELECT r."finishedAt", 'run ' || r.status::text FROM agent_runs r JOIN c ON c.run = r.id::text
UNION ALL SELECT o."createdAt", 'reply queued' FROM channel_outbound o JOIN c ON o."dedupeKey" LIKE 'run:' || c.run || ':%'
UNION ALL SELECT o."sentAt", 'reply sent' FROM channel_outbound o JOIN c ON o."dedupeKey" LIKE 'run:' || c.run || ':%'
ORDER BY 1;
COMMIT;
