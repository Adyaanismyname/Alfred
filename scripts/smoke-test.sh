#!/usr/bin/env bash
# Checks a deployed Alfred end to end and prints PASS/FAIL per step. Prints no secrets.
#
#   read -rs API_OWNER_TOKEN && export API_OWNER_TOKEN      # type/paste the token; it is not echoed
#   ./scripts/smoke-test.sh https://your-alfred-host
#
# Without API_OWNER_TOKEN only the unauthenticated checks run.
# Steps 4-5 call the real LLM provider (a few cents at most) and use the demo tool demo_send_note,
# which has no real-world effect.
set -u
BASE="${1:-}"
[ -n "$BASE" ] || { echo "usage: $0 https://host" >&2; exit 2; }
BASE="${BASE%/}"
TOKEN="${API_OWNER_TOKEN:-}"
fail=0; ok() { printf '  PASS  %s\n' "$1"; }; bad() { printf '  FAIL  %s\n' "$1"; fail=1; }
get()  { curl -s -m 20 -H "Authorization: Bearer $TOKEN" "$BASE$1"; }
post() { curl -s -m 20 -X POST -H "Authorization: Bearer $TOKEN" -H 'content-type: application/json' "$BASE$1" ${2:+-d "$2"}; }
field() { grep -o "\"$1\":\"[^\"]*\"" | head -1 | cut -d'"' -f4; }

echo "== 1. Reachable, valid TLS, healthy"
r=$(curl -s -m 20 -w ' %{http_code}' "$BASE/health/live") && [ "${r##* }" = 200 ] && ok "health/live: ${r% *}" || bad "health/live: $r"
r=$(curl -s -m 20 -w ' %{http_code}' "$BASE/health/ready") && [ "${r##* }" = 200 ] && ok "health/ready: ${r% *}" || bad "health/ready: $r"
code=$(curl -s -m 20 -o /dev/null -w '%{http_code}' "$BASE/v1/tools")
[ "$code" = 401 ] && ok "unauthenticated /v1/tools is refused (401)" || bad "unauthenticated /v1/tools returned $code (expected 401)"

if [ -z "$TOKEN" ]; then echo; echo "API_OWNER_TOKEN not set: skipping authenticated steps."; exit $fail; fi

echo "== 2. Token accepted"
code=$(curl -s -m 20 -o /dev/null -w '%{http_code}' -H "Authorization: Bearer $TOKEN" "$BASE/v1/tools")
[ "$code" = 200 ] && ok "token accepted" || { bad "token rejected or API error ($code)"; exit 1; }

echo "== 3. Tools reachable through the MCP server"
tools=$(get /v1/tools)
for t in system_get_time demo_send_note memory_search memory_propose; do
  echo "$tools" | grep -q "\"$t\"" && ok "tool $t" || bad "tool $t missing"
done

wait_run() { # runId -> prints final run JSON; returns 0 if SUCCEEDED
  local id="$1" i s out
  for i in $(seq 1 40); do
    out=$(get "/v1/runs/$id"); s=$(echo "$out" | field status)
    case "$s" in SUCCEEDED|FAILED|CANCELLED) echo "$out"; [ "$s" = SUCCEEDED ]; return;; esac
    sleep 3
  done
  echo "$out"; return 1
}
explain_failure() { # taskId
  local t; t=$(get "/v1/tasks/$1")
  echo "        task status: $(echo "$t" | field status), reason: $(echo "$t" | field lastError)"
  echo "        hint: llm_auth = wrong Groq key; llm_bad_request = model name Groq rejects; limit:* = a safety limit"
}

echo "== 4. A real run through the queue, worker and Groq"
r=$(post /v1/runs '{"message":"What is the current date and time for me? Use your tool."}')
rid=$(echo "$r" | field runId); tid=$(echo "$r" | field taskId)
if [ -z "$rid" ]; then bad "could not start a run: $r"; exit 1; fi
ok "run accepted (202)"
if out=$(wait_run "$rid"); then ok "run SUCCEEDED"; echo "        answer: $(echo "$out" | field answer | cut -c1-160)"; else
  bad "run did not succeed within 2 minutes (status: $(echo "$out" | field status))"; explain_failure "$tid"
  echo "        if it is still QUEUED, the agent-worker is not running: check its logs in Dokploy"; fi

echo "== 5. Approval flow (nothing real is sent)"
r=$(post /v1/runs '{"message":"Send a note to test@example.com saying hello. Use demo_send_note."}')
rid=$(echo "$r" | field runId); tid=$(echo "$r" | field taskId)
aid=""; for i in $(seq 1 30); do aid=$(get '/v1/approvals?status=PENDING' | field id); [ -n "$aid" ] && break; sleep 3; done
if [ -z "$aid" ]; then bad "run never asked for approval"; explain_failure "$tid"; else
  ok "paused for approval (nothing executed yet)"
  code=$(curl -s -m 20 -o /dev/null -w '%{http_code}' -X POST -H "Authorization: Bearer $TOKEN" "$BASE/v1/approvals/$aid/approve")
  [ "$code" = 201 ] && ok "approved" || bad "approve returned $code"
  code=$(curl -s -m 20 -o /dev/null -w '%{http_code}' -X POST -H "Authorization: Bearer $TOKEN" "$BASE/v1/approvals/$aid/approve")
  [ "$code" = 409 ] && ok "approving twice is refused (409)" || bad "second approve returned $code (expected 409)"
  if wait_run "$rid" >/dev/null; then ok "run resumed and SUCCEEDED"; else bad "run did not finish after approval"; explain_failure "$tid"; fi
fi

echo; [ $fail = 0 ] && echo "ALL CHECKS PASSED" || echo "SOME CHECKS FAILED"
exit $fail
