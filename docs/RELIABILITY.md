# Reliability

**Principle: the model understands and words the reply; code controls what can be done and records what was done.**

Alfred used to block replies with keyword and regular-expression checks (`grounding.ts`). They rejected valid answers
(command output, clarifying questions, email briefings, "your assignment was submitted", rounded times), each time
costing extra model calls and sometimes withholding the answer. On 2026-11-29 the owner had them taken out of the reply
path. **Nothing now verifies what a reply says.** A model that invents a figure, a name or an action will be believed
unless the owner notices. What is still guaranteed is below.

Code: `packages/agent-core/src/{loop,evidence,confirm,schema,routing,grounding}.ts`.

## Guaranteed by code

| Guarantee                                  | Enforced by                                                                                                                                                                                                                            | Tested in                                         |
| ------------------------------------------ | -------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- | ------------------------------------------------- |
| Approval for consequential actions         | Permission engine, HMAC grants bound to exact arguments, MCP server re-check. The approval prompt is built from the arguments, never from the model's wording.                                                                         | `permissions.test.ts`, `agent-run.db.test.ts`     |
| Side effects happen at most once           | Journaled before execution, never auto-retried, unknown outcome => reconciliation; identical writes in a run are blocked.                                                                                                              | `journal.test.ts`, `recovery.db.test.ts`          |
| Arguments and results match their schemas  | `schema.ts` (Ajv): arguments are checked **before** execution; a result that breaks its output schema is discarded before the model sees it.                                                                                           | `reliability-loop.test.ts`                        |
| External actions are independently checked | A policy's `verify` tool runs after the action (`gmail_send_draft`, `gmail_schedule_draft`, `calendar_create_event`, `whatsapp_send_message`, `demo_send_note`).                                                                       | `reliability-loop.test.ts`                        |
| The owner learns what really happened      | `confirm.ts` writes one line per external action from the execution record ("Confirmed", "Done, not double-checked", "Check failed", "Failed"), above the model's reply. A failed change to Alfred's own data is listed unless redone. | `reliability.test.ts`, `reliability-loop.test.ts` |
| A failed run does not invite a repeat      | If a run fails after a change went through, the failure message names what already ran.                                                                                                                                                | `channel.db.test.ts`                              |
| Calculations and dates                     | `util_calculate` / `util_date_math` exist and the prompt asks for them (asking is all it is).                                                                                                                                          | `toolkit.test.ts`                                 |

## Left to the model (prompt, not enforcement)

Report what tool results show; never invent results, names, figures or actions; say when something failed, is stale,
unsure or inferred. A failed lookup is returned to the model, which decides how to tell the owner. **The absence of a
confirmation line is the sign that no external action ran**, whatever the reply says.

Confirmation lines are stored with the reply, so a model could imitate one in a later turn. The prompt forbids it;
nothing enforces that.

## Shadow mode

`AGENT_SHADOW_CHECKS=true` runs the old checks on each final reply and records `answer.checked` events with the codes
(`no_evidence_for_domain`, `unsupported_figure`, `unverified_action_claim`; never the text). The reply is delivered
unchanged, with no extra model call. Off by default. It exists to measure the checks, not to act on them: do not make
them blocking again, and do not add words or exceptions to them to fix a conversation.

The checks that depended on the removed structured-answer format (citations, per-fact names) were deleted with it.

## Evaluation

```bash
pnpm eval -- --offline oracle   # scripted ideal run: validates tasks, scorer and harness; free, runs in CI
pnpm eval                       # LIVE on Groq: 60 tasks, baseline and harness configurations
pnpm eval:live                  # LIVE, production path, multi-turn, LLM judge (Groq, or Cloudflare credentials)
```

The live report gives factual support (judge), naturalness (judge), task completion, tokens, latency, and the old
checker's **false rejections**: replies the judge calls supported, in turns that did the right thing, that it would
have rejected. Judge verdicts are model-graded.

What offline runs show: the scripted ideal run scores 100% on all 60 tasks, and the old checker would have rejected
2 of its 54 correct answers (both honest refusals). A scripted hallucinating model now reaches the user. Neither says
how a real model behaves. **No live evaluation has been run on this design.**

## Limits

1. Invented facts and invented actions are not stopped. This is the deliberate trade for not rejecting valid replies.
2. Actions without a verifier are reported as "not double-checked".
3. A tool that errors may still have acted; the line says it "did not report success", not that nothing happened.
4. Tool contracts matter: instants in UTC **and** local time, a declared `outputSchema`, and for actions a result that
   says what was acted on (the confirmation shows `to`, `recipient`, `subject`, `title`, `summary` or the command).
