import { normalizeAgentName } from "@/config/config";
import { INTERNAL_HELPER_AGENTS, SKIPPED_HELPER_AGENTS } from "@/config/constants";

/**
 * Host-internal helper agents (title, summary, compaction). Their requests run
 * in the user's session but must not become its original agent or trigger the cut-stream
 * refusal.
 */
export function isInternalHelperAgent(agent: string | undefined): boolean {
  return agent !== undefined && INTERNAL_HELPER_AGENTS.has(normalizeAgentName(agent));
}

/** True for helper agents whose requests skip chat.params entirely (title, summary). */
export function skipsChatParams(agent: string | undefined): boolean {
  return agent !== undefined && SKIPPED_HELPER_AGENTS.has(normalizeAgentName(agent));
}
