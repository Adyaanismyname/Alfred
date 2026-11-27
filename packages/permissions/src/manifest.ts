import { ToolPolicy } from '@alfred/contracts';
import { codingDefs, integrationDefs, utilityDefs } from './manifest-integrations.js';

import type { ToolDef } from './manifest-integrations.js';

/**
 * The single, code-reviewed source of tool policy. Both the agent and the MCP server import it.
 * MCP descriptions/annotations are never trusted for authorization. To add an integration,
 * add its tools here, then implement them in the MCP server. The agent loop is untouched.
 */
const defs: ToolDef[] = [
  {
    name: 'system_get_time',
    description: 'Current time in UTC and in the user timezone.',
    risk: 'read',
    idempotency: 'naturally_idempotent',
  },
  {
    // DEMO tool: exercises the approval path end-to-end without any real external effect.
    name: 'demo_send_note',
    description:
      'DEMO ONLY: queue a note to a recipient in an in-memory outbox. Requires approval.',
    risk: 'approval_required',
    externalSideEffects: true,
    requiresApproval: true,
    idempotency: 'not_idempotent',
    verify: {
      tool: 'demo_verify_note',
      argsFrom: { position: 'result.position', recipient: 'args.recipient', text: 'args.text' },
    },
  },
  {
    name: 'memory_search',
    description:
      'Search stored memories (preferences, projects, contacts, rules). Returns confirmed and proposed items, each marked with its status and source.',
    risk: 'read',
    idempotency: 'naturally_idempotent',
  },
  {
    name: 'memory_propose',
    description:
      'Propose a memory about the user. It is stored as UNCONFIRMED until the user confirms it; never treat it as fact.',
    risk: 'internal_write',
    readOnly: false,
    idempotency: 'key_required',
  },
  ...integrationDefs,
  ...codingDefs,
  ...utilityDefs,
  // Restricted example: registered so it is *known and denied*, never executable.
  {
    name: 'admin_rotate_credentials',
    description: 'Reserved. Credential changes are never performed by the agent.',
    risk: 'restricted',
    externalSideEffects: true,
    requiresApproval: true,
    idempotency: 'not_idempotent',
  },
];

function build(d: (typeof defs)[number]): ToolPolicy {
  const risk = d.risk;
  return ToolPolicy.parse({
    namespace: d.name.split('_')[0],
    readOnly: risk === 'read',
    externalSideEffects: false,
    requiresApproval: false,
    requiredPermissions: [],
    timeoutMs: 15_000,
    retry: risk === 'read' ? { maxAttempts: 2, backoffMs: 300 } : { maxAttempts: 1, backoffMs: 0 },
    idempotency: 'naturally_idempotent',
    ...d,
  });
}

export class ToolPolicyRegistry {
  private byName = new Map<string, ToolPolicy>();
  constructor(policies: ToolPolicy[] = defs.map(build)) {
    for (const p of policies) {
      if (this.byName.has(p.name)) throw new Error(`duplicate tool policy: ${p.name}`);
      this.byName.set(p.name, p);
    }
  }
  get(name: string): ToolPolicy | undefined {
    return this.byName.get(name);
  }
  require(name: string): ToolPolicy {
    const p = this.get(name);
    if (!p) throw new Error(`tool "${name}" has no policy in the manifest`);
    return p;
  }
  all(): ToolPolicy[] {
    return [...this.byName.values()];
  }
}

export const defaultRegistry = new ToolPolicyRegistry();
