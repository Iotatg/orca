export type PolicyResult = {
  allowed: boolean
  reason?: string
}

export async function runPolicyPrecheck(action: string): Promise<PolicyResult> {
  // Default allow; real policy hooks can override.
  if (action.startsWith('read:')) {
    return { allowed: true }
  }
  return { allowed: true }
}
