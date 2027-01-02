export type ConsoleLifecycleState = 'ready' | 'running' | 'decision_required' | 'resuming' | 'completed' | 'blocked'
export type BridgeOutboxStatus = 'none' | 'pending' | 'dispatched' | 'confirmed' | 'unknown' | 'failed'

export type ConsolePollInput = {
  signInRequired: boolean
  readOnly: boolean
  state: ConsoleLifecycleState | undefined
  multiCardBridge?: boolean
  sessionCardCount?: number
}

export type BridgeResetCandidate = {
  authenticated: boolean
  runKind: 'native' | 'bridge'
  state: ConsoleLifecycleState
  outbox: ReadonlyArray<{ status: string }>
  sessionCards?: ReadonlyArray<{
    runKind: 'native' | 'bridge'
    state: ConsoleLifecycleState
    outboxStatus: BridgeOutboxStatus
  }>
}

/** Background poll cadence for the console UI.
 * - Visitors (`readOnly`) poll every 2000ms in every state while watch mode is permitted.
 * - Operators poll every 800ms during active transitions (`running`, `resuming`).
 * - Operators poll every 2000ms while `ready` so newly arriving external bridge
 *   requests (`/api/external/decisions`) appear without a manual page reload in
 *   both single-run and multi-card configurations.
 * - Operators in multi-card sessions also poll every 2000ms while viewing
 *   `decision_required` (or `completed` when `multiCardBridge` is enabled) so
 *   newly enqueued cards surface in the review session list. */
export function consolePollIntervalMs(input: ConsolePollInput): number | null {
  if (input.signInRequired) return null
  if (input.readOnly) return 2000
  if (input.state === 'running' || input.state === 'resuming') return 800
  if (input.state === 'ready') return 2000
  const watchMultiCard = Boolean(input.multiCardBridge) || (input.sessionCardCount ?? 0) > 1
  if (input.state === 'decision_required' && watchMultiCard) return 2000
  if (input.state === 'completed' && input.multiCardBridge) return 2000
  return null
}

function isResolvedOutboxStatus(status: string): boolean {
  return status === 'confirmed' || status === 'failed'
}

/** Whether the console should expose an operator reset/archive control for a
 * bridge run in `resuming`.
 *
 * Bridge runs never auto-advance to `completed` (`advancePhases` skips them),
 * so once every outbox operation has reached a terminal state (`confirmed` or
 * `failed`), the operator needs an archive/reset control to clear the console
 * and accept subsequent external intakes.
 *
 * In a multi-card session, `DELETE /api/state` archives all active tenant runs
 * atomically, so reset is exposed only once no card is still awaiting decision
 * or carrying unresolved (`pending` / `dispatched` / `unknown`) outbox ops.
 * The server's transactional `SESSION_CHANGED` (snapshot `expectedRunIds`) and
 * `BRIDGE_OPS_UNRESOLVED` guards remain authoritative. */
export function canResetResolvedBridgeRun(state: BridgeResetCandidate | null | undefined): boolean {
  if (!state || !state.authenticated) return false
  if (state.runKind !== 'bridge' || state.state !== 'resuming') return false
  if (state.outbox.length === 0 || !state.outbox.every(op => isResolvedOutboxStatus(op.status))) {
    return false
  }
  const cards = state.sessionCards ?? []
  if (cards.length > 1) {
    return cards.every(card => (
      card.runKind === 'bridge'
        ? card.state === 'resuming' && isResolvedOutboxStatus(card.outboxStatus)
        : card.state === 'completed' || card.state === 'blocked'
    ))
  }
  return true
}

/** Captures the active run IDs displayed by the current console snapshot so
 * `DELETE /api/state` can reject archiving with `SESSION_CHANGED` if a new
 * external bridge request or reopened cycle arrived after the last poll. */
export function resetExpectedRunIds(
  state: { runId?: string | null, sessionCards?: ReadonlyArray<{ runId: string }> } | null | undefined,
): string[] | undefined {
  if (!state) return undefined
  if (state.sessionCards && state.sessionCards.length > 0) {
    return state.sessionCards.map(card => card.runId)
  }
  return state.runId ? [state.runId] : []
}
