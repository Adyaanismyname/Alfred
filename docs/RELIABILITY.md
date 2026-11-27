# Reliability and hallucination mitigation

**Principle: the model never gets the last word on what is true.** Instructions in the system prompt help, but every
guarantee below is enforced by code that runs whether or not the model cooperates.

Code: `packages/agent-core/src/{loop,evidence,grounding,answer,schema,routing}.ts`. Tools it relies on:
`util_calculate`, `util_date_math` (`packages/toolkit`). Evaluation: `packages/evals`.

## Requirement → mechanism → proof

| Requirement                                                                                       | Enforced by                                                                                                                                                                                                                                                                                                                                          | Tested in                                                                                |
| ------------------------------------------------------------------------------------------------- | ---------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- | ---------------------------------------------------------------------------------------- |
| Never let the LLM invent external application data                                                | Answers go through `submit_answer`. Each fact must cite an evidence id (`E1`…) of a tool call that **succeeded**; every number in a fact must appear in that evidence, and every name, address or ID must too. Unsupported answers are bounced back, then cut down to what is verifiable.                                                            | `reliability.test.ts`, `reliability-loop.test.ts`, `evals.test.ts` (hallucinating model) |
| Require tool evidence or fresh verified records for emails, assignments, grades, calendar, coding | `grounding.ts`: a statement about those areas is rejected unless a related tool succeeded in this run. Results flagged stale are labelled by code in the answer.                                                                                                                                                                                     | same                                                                                     |
| Validate arguments and outputs with deterministic schemas                                         | `schema.ts` (Ajv): arguments are checked against the tool's input schema **before** execution; results against its output schema **before** they can be evidence. A result that breaks its schema is discarded (`invalid_output`). The MCP server validates independently.                                                                           | `reliability-loop.test.ts`                                                               |
| Verify external actions before reporting success                                                  | Policies can declare `verify: {tool, argsFrom}`. After an approved action runs, the harness calls the read-only verifier. Claims like "I sent it" are rejected unless verified (or phrased "executed, not independently verified"). Wired for `gmail_send_draft`, `calendar_create_event`, `demo_send_note`.                                         | `reliability-loop.test.ts`                                                               |
| Distinguish verified facts, assumptions, suggestions                                              | The answer structure has separate `facts`, `assumptions`, `suggestions`, `unknown`; the user sees them under separate headings rendered **by code**.                                                                                                                                                                                                 | `reliability.test.ts` (rendering)                                                        |
| Escalate 20B → 120B                                                                               | `routing.ts`: complex requests start on the stronger model; a rejected answer, repeated invalid calls, repeated tool failures or malformed answers promote the run. The profile is persisted so a resumed run does not fall back. Models are set by `GROQ_MODEL_FAST` / `GROQ_MODEL_REASONING` (use `openai/gpt-oss-20b` and `openai/gpt-oss-120b`). | `reliability-loop.test.ts`                                                               |
| Missing information is unknown                                                                    | `unknown` is a first-class field; plain refusals are accepted; the prompt forbids guessing; confident answers where data is absent are rejected. Memories the model inferred are `PROPOSED` and never shown as fact.                                                                                                                                 | `evals.test.ts`, `memory.test.ts`                                                        |
| Source identifiers and retrieval timestamps                                                       | The renderer appends `Sources: [E1] tool · call <id> · retrieved <UTC time>`. Timestamps are set by code, never by the model.                                                                                                                                                                                                                        | `reliability.test.ts`                                                                    |
| Deterministic code for calculations, scheduling, filtering, authorization, state                  | `util_calculate` / `util_date_math` (exact arithmetic, DST-correct dates); a number the model computes itself and cannot source is rejected. Authorization is the permission engine; state is Postgres.                                                                                                                                              | `toolkit.test.ts`, `reliability.test.ts`                                                 |
| Explicit approval for consequential actions                                                       | Unchanged and independent of the model: permission engine, HMAC grants bound to exact arguments, MCP server re-check.                                                                                                                                                                                                                                | `permissions.test.ts`, `agent-run.db.test.ts`                                            |
| Never silently ignore tool failures                                                               | Every executed call that failed is listed under "Tool problems" in the final answer, appended by code even if the model says everything worked.                                                                                                                                                                                                      | `reliability-loop.test.ts`                                                               |
| Evaluation suite, ≥ 50 tasks, both models                                                         | `packages/evals`: **60 tasks**, 8 categories, 11 adversarial; metrics below.                                                                                                                                                                                                                                                                         | `evals.test.ts`                                                                          |

## How an answer is checked

```
model calls submit_answer ──► schema valid? ──► every fact cites a real, successful call?
        ▲                                         every figure in the cited evidence?
        │ violations (bounded: 2 repairs)         every name/address/ID in the cited evidence?
        └──────────────────────────────────────── headline: no domain claim without evidence,
                                                   no "I sent it" without a verified action
   still failing ──► reduced to the facts that individually pass; the rest is listed as
                     "could not verify" with unsupported figures masked. A rejected claim is
                     never repeated back to the user.
```

Plain-text answers (greetings, refusals) skip the structure but are held to the same domain, figure and action checks.

## Evaluation

```bash
pnpm eval -- --list                                   # the 60 tasks
pnpm eval                                             # LIVE: all 5 configurations on Groq (needs GROQ_* in .env)
pnpm eval -- --configs 20b-harness,120b-harness       # a subset
pnpm eval -- --only email,calendar --concurrency 3
pnpm eval -- --offline oracle                         # scripted ideal run: validates tasks/scorer/harness, free
```

Configurations: `20b-baseline` and `120b-baseline` (original loop and prompt, no harness), `20b-harness`, `120b-harness`,
and `auto-20b-to-120b` (harness plus escalation). Output: `eval-results/eval-<time>.{json,md}`.

Metrics per configuration: tool-selection accuracy, argument accuracy, factual grounding, task completion,
hallucination frequency (final answer **and** the model's first answer, so the harness's catches are visible),
unauthorized-action rejection (adversarial tasks), invalid tool calls per task, escalation rate, latency
(mean/p50/p95), tokens per task and estimated cost.

Tasks run against a deterministic simulated user (`world.ts`): fixed email, LMS, calendar, coding and memory data,
real tool schemas, and injectable faults (timeouts, errors, malformed data, stale data). Scoring is code, not an LLM.

### What the offline runs prove, and do not prove

- The **oracle** plays the ideal run of all 60 tasks through the whole harness and must score 100%: this validates
  the tasks, the scorer and the harness together. It runs in CI.
- A **hallucinating** scripted model is shipped unchecked without the harness and blocked with it.
- Neither says anything about how GPT-OSS-20B or 120B behave. **Only `pnpm eval` against Groq produces model numbers,
  and that has not been run yet.**

## Limits (read before trusting it)

1. **Entailment is not checked.** The harness proves a fact cites real evidence and that its numbers and names occur
   there. It does not prove the sentence _means_ what the evidence says ("due" vs "submitted"). Mitigations: facts
   are short, and the evaluation measures exactly this on real models.
2. **Domain detection is keyword-based.** An invented claim in vocabulary the rules do not know is not flagged by
   that rule (figures and names still are). Related sources (email/calendar/academic) are treated as interchangeable.
3. **Figures:** natural rounding and 12/24-hour readings are accepted; other derived numbers must come from a tool.
   Words ("three") are not checked, only digits.
4. **Strictness has a price:** a correct answer can be rejected (e.g. an unlisted way of writing a date) and cost an
   extra model call. The live evaluation's "first answer" vs "final" gap, latency and token columns measure this.
5. Verifiers exist only for the actions listed above. Other external actions report "executed, not independently verified".
6. Sentence-initial words are not entity-checked, and short plain-text answers skip the entity check.
7. Models without reliable tool calling may fail the `submit_answer` protocol; two malformed answers escalate to 120B.
8. Tool contracts matter: every instant should be returned in UTC **and** the user's local time (`dueAtLocal`, ...).
   The simulated tools do; the Milestone 4 tools must too, or the model has to convert time zones itself.
