export interface MemoryProposal {
  projectKey: string;
  canonicalMemoryKey: string;
  summary: string;
  evidenceHash: string;
}

/**
 * Project-scoped read/proposal adapter for Tokyo canonical Memory (xyefkykwuppbweabvvmk).
 * Never duplicates Memory storage or auto-promotes model outputs to canonical Memory.
 */
export function buildMemoryProposalRecord(proposal: MemoryProposal) {
  return {
    canonical_memory_key: proposal.canonicalMemoryKey,
    canonical_memory_hash: proposal.evidenceHash,
    access_mode: "proposal" as const,
    proposal_status: "pending" as const,
    project_key: proposal.projectKey,
  };
}
