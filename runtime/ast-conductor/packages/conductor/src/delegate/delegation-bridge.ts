/**
 * Single adapter for the runtime-dsh delegation policy.
 *
 * M1a packaging gap: `@ast/runtime-dsh` exports presets/session/profile/etc.
 * but not `subagent-bridge`, which is the typed face of the shared
 * `delegation-policy.mjs`. This relative re-export keeps the policy single-
 * sourced instead of copying rules into the conductor; follow-up is to add a
 * package export in @ast/runtime-dsh.
 */
export { evaluateDelegationAllowed } from '../../../runtime-dsh/src/subagent-bridge.js'
export type { DelegationDecision, DelegationRequest } from '../../../runtime-dsh/src/subagent-bridge.js'
