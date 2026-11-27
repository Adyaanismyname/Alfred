import type { ApprovalGrant, Principal, ToolPolicy } from '@alfred/contracts';
import { verifyGrant } from './approvals.js';
import { accountFor, actionHash } from './canonical.js';
import type { ToolPolicyRegistry } from './manifest.js';

export interface PermissionRequest {
  tool: string;
  args: Record<string, unknown>;
  principal: Principal;
  /** Grants already issued for this run (from approved requests). */
  grants: ApprovalGrant[];
  /** Remaining budget; actions are refused when exhausted. */
  budgetExhausted?: boolean;
  now?: number;
}

export type PermissionDecision =
  | { effect: 'allow'; policy: ToolPolicy; actionHash: string; grant?: ApprovalGrant }
  | { effect: 'needs_approval'; policy: ToolPolicy; actionHash: string; reason: string }
  | { effect: 'deny'; reason: string; actionHash?: string };

export interface PermissionEngine {
  decide(req: PermissionRequest): PermissionDecision;
}

/** Deterministic, LLM-independent policy evaluation. Runs before every tool call. */
export class DefaultPermissionEngine implements PermissionEngine {
  constructor(
    private readonly registry: ToolPolicyRegistry,
    private readonly approvalSecret: string,
  ) {}

  decide(req: PermissionRequest): PermissionDecision {
    const policy = this.registry.get(req.tool);
    if (!policy) return { effect: 'deny', reason: `unknown tool "${req.tool}"` };
    if (policy.risk === 'restricted')
      return {
        effect: 'deny',
        reason: `"${req.tool}" is restricted and cannot be executed by the agent`,
      };

    const missing = policy.requiredPermissions.filter(
      (p) => !req.principal.permissions.includes(p),
    );
    if (missing.length)
      return { effect: 'deny', reason: `missing permissions: ${missing.join(', ')}` };

    const account = accountFor(policy, req.args);
    const hash = actionHash({ tool: req.tool, account, args: req.args });

    // Side effects while the budget is exhausted are refused; reads remain allowed.
    if (req.budgetExhausted && !policy.readOnly)
      return { effect: 'deny', reason: 'spending limit reached', actionHash: hash };

    if (!policy.requiresApproval && (policy.risk === 'read' || policy.risk === 'internal_write'))
      return { effect: 'allow', policy, actionHash: hash };

    const now = req.now ?? Date.now();
    const grant = req.grants.find(
      (g) =>
        g.argsHash === hash &&
        verifyGrant(this.approvalSecret, g, { tool: req.tool, account, args: req.args }, now).ok,
    );
    if (grant) return { effect: 'allow', policy, actionHash: hash, grant };
    return {
      effect: 'needs_approval',
      policy,
      actionHash: hash,
      reason: `"${req.tool}" has external side effects and requires approval`,
    };
  }
}
