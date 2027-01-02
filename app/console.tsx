'use client'

/* The three-state console (RULING M3). States change hierarchy, not badges:
 * running → progress dominates; decision_required → the decision dominates;
 * resuming/completed → proof dominates. Wording per RULING M1: never "paused".
 *
 * Watch mode: visitors get every state rendered read-only — no run/decide/
 * reset/probe affordances — plus an operator sign-in card outside the state
 * panel. The server decides (`authenticated` on /api/state); the browser never
 * stores tokens (cookie only, same-origin fetch). */
import { useCallback, useEffect, useRef, useState } from 'react'
import { canResetResolvedBridgeRun, consolePollIntervalMs, resetExpectedRunIds } from './console-lifecycle'
import { ThemeToggle } from './theme-toggle'

type Milestone = { label: string, detail: string, at: string }

type ReviewCardSummary = {
  runId: string
  runKind: 'native' | 'bridge'
  state: 'ready' | 'running' | 'decision_required' | 'resuming' | 'completed' | 'blocked'
  question: string | null
  sourceSystem: string | null
  coordination: { documentId: string, questionId: string, revision: number } | null
  decisionChoice: string | null
  outboxStatus: 'none' | 'pending' | 'dispatched' | 'confirmed' | 'unknown' | 'failed'
  startedAt: string | null
}

type ConsoleState = {
  schema: string
  runId: string
  runKind: 'native' | 'bridge'
  state: 'ready' | 'running' | 'decision_required' | 'resuming' | 'completed' | 'blocked'
  invocationA: string | null
  invocationB: string | null
  startedAt: string | null
  completedAt: string | null
  milestones: Milestone[]
  decisionRequest: {
    question: string
    options: Array<{ id: string, label: string }>
    humanTerms?: string
    whoIsAffected?: string
    tradeoffFindingId?: string
    sourceSystem?: string
    contextRefs?: string[]
  } | null
  decision: { choice: string, rationale: string, decidedAt: string } | null
  consumption: { receiptId: string, decisionDigest: string, successorInvocationId: string, claimedAt: string } | null
  replayProbe: { attemptedBy: string, result: string, detail: string } | null
  effect: { effect: string, mode: string, noExternalMutationPerformed: boolean, exactPayload: Record<string, unknown> } | null
  outbox: Array<{ opKey: string, kind: string, targetSystem: string, status: string, result: unknown, dispatchedAt: string | null, resolvedAt: string | null }>
  artifacts: Array<{ name: string, kind: string, valid: boolean }>
  sessionCards?: ReviewCardSummary[]
  heading: string
  subheading: string
  agentDispatchError: string | null
  executionMode: string
  agent: { ok: boolean, error?: string, result?: { result?: { status?: string } } } | null
  privateLocal?: boolean
  multiCardBridge?: boolean
  authenticated: boolean
}

type Tone = 'neutral' | 'active' | 'warning' | 'info' | 'success' | 'danger' | 'authority'

const TONE_BADGE_STYLE: Record<Tone, React.CSSProperties> = {
  neutral: {
    backgroundColor: 'var(--tone-neutral-bg)',
    color: 'var(--tone-neutral-text)',
    borderColor: 'var(--tone-neutral-border)',
  },
  active: {
    backgroundColor: 'var(--tone-active-bg)',
    color: 'var(--tone-active-text)',
    borderColor: 'var(--tone-active-border)',
  },
  warning: {
    backgroundColor: 'var(--tone-warning-bg)',
    color: 'var(--tone-warning-text)',
    borderColor: 'var(--tone-warning-border)',
  },
  info: {
    backgroundColor: 'var(--tone-info-bg)',
    color: 'var(--tone-info-text)',
    borderColor: 'var(--tone-info-border)',
  },
  success: {
    backgroundColor: 'var(--tone-success-bg)',
    color: 'var(--tone-success-text)',
    borderColor: 'var(--tone-success-border)',
  },
  danger: {
    backgroundColor: 'var(--tone-danger-bg)',
    color: 'var(--tone-danger-text)',
    borderColor: 'var(--tone-danger-border)',
  },
  authority: {
    backgroundColor: 'var(--tone-authority-bg)',
    color: 'var(--tone-authority-text)',
    borderColor: 'var(--tone-authority-border)',
  },
}

const STATE_TONE_KEY: Record<ConsoleState['state'], Tone> = {
  ready: 'neutral',
  running: 'active',
  decision_required: 'warning',
  resuming: 'info',
  completed: 'success',
  blocked: 'danger',
}

const STATE_RAIL_COLOR: Record<ConsoleState['state'], string | undefined> = {
  ready: undefined,
  running: 'var(--tone-active-rail)',
  decision_required: 'var(--tone-warning-rail)',
  resuming: 'var(--tone-info-rail)',
  completed: 'var(--tone-success-rail)',
  blocked: 'var(--tone-danger-rail)',
}

function StatusPill({ tone, children, mono = false }: { tone: Tone, children: React.ReactNode, mono?: boolean }) {
  return (
    <span
      style={TONE_BADGE_STYLE[tone]}
      className={`inline-flex items-center rounded border px-2 py-0.5 text-xs font-medium leading-5 ${mono ? 'font-mono' : ''}`}
    >
      {children}
    </span>
  )
}

function OperatorSignIn({ onSignedIn, privateLocal = false }: { onSignedIn: () => Promise<void>, privateLocal?: boolean }) {
  const [passcode, setPasscode] = useState('')
  const [signingIn, setSigningIn] = useState(false)
  const [error, setError] = useState<string | null>(null)

  async function signIn(event: React.FormEvent) {
    event.preventDefault()
    if (!passcode || signingIn) return
    setSigningIn(true)
    setError(null)
    try {
      const response = await fetch('/api/operator/login', {
        method: 'POST',
        headers: { 'content-type': 'application/json' },
        body: JSON.stringify({ passcode }),
      })
      if (!response.ok) {
        const body = await response.json().catch(() => ({ error: 'UNKNOWN' }))
        setError(body.error === 'RATE_LIMITED'
          ? 'Too many attempts — wait a few minutes and try again'
          : 'Sign-in failed — check the operator passcode')
        return
      }
      setPasscode('')
      await onSignedIn()
    } catch {
      setError('NETWORK_ERROR: could not reach the console server')
    } finally {
      setSigningIn(false)
    }
  }

  return (
    <form
      onSubmit={signIn}
      aria-label="Operator sign-in"
      className="wd-panel rounded-xl px-6 py-5"
    >
      <div className="mb-3 flex flex-wrap items-center justify-between gap-2">
        <div>
          <h3 className="text-sm font-semibold text-[var(--text-primary)]">Operator sign-in</h3>
          <p className="mt-0.5 text-xs text-[var(--text-muted)]">
            {privateLocal
              ? 'Sign in with the operator passcode to access this console and record decisions.'
              : 'Visitors watch in read-only mode. The operator passcode unlocks running the demo and deciding.'}
          </p>
        </div>
        <StatusPill tone="authority">operator only</StatusPill>
      </div>
      <div className="flex flex-wrap items-center gap-2.5">
        <input
          type="password"
          value={passcode}
          onChange={e => setPasscode(e.target.value)}
          aria-label="Operator passcode"
          placeholder="Operator passcode"
          autoComplete="one-time-code"
          className="min-w-56 flex-1 rounded-lg border border-[var(--border-strong)] bg-[var(--surface-canvas)] px-3 py-2 text-sm text-[var(--text-primary)] placeholder:text-[var(--text-muted)] focus-visible:border-[var(--accent-primary)] focus-visible:outline-none focus-visible:ring-1 focus-visible:ring-[var(--accent-primary)]"
        />
        <button
          type="submit"
          disabled={signingIn || !passcode}
          className="wd-btn-primary rounded-lg px-4 py-2 text-sm font-medium focus-visible:outline-2 focus-visible:outline-offset-2 focus-visible:outline-[var(--accent-primary)] disabled:cursor-not-allowed disabled:opacity-40"
        >
          {signingIn ? 'Signing in…' : 'Sign in'}
        </button>
      </div>
      {error && (
        <p
          role="alert"
          style={TONE_BADGE_STYLE.danger}
          className="mt-3 rounded-md border px-3 py-2 text-xs font-medium"
        >
          Stopped: {error}
        </p>
      )}
    </form>
  )
}

/** The invocation id that actually executed phase A: for AgentCore runs the
 * runtime returns its own id (recorded in the agent-start artifact); the
 * deterministic run's console-minted id IS the invocation. */
function invocationAId(state: ConsoleState): string {
  if (state.executionMode === 'agentcore') {
    const runtime = (state.agent?.result as { result?: { invocationA?: string } } | undefined)?.result?.invocationA
    if (typeof runtime === 'string' && runtime.length > 0) return runtime
  }
  return state.invocationA ?? '—'
}

/** Run-record clock — date included, so events crossing UTC midnight never
 * render as if time ran backwards (receipts carry the full ISO stamps). */
function clockOf(iso: string | null | undefined): string {
  if (!iso) return '—'
  return iso.slice(0, 23).replace('T', ' ') + 'Z'
}

function modeBadge(state: ConsoleState): { label: string, tone: Tone } {
  if (state.runKind === 'bridge') {
    return { label: 'Bridge run · external request', tone: 'authority' }
  }
  if (state.executionMode === 'agentcore') {
    return { label: 'Live AgentCore · dry-run', tone: 'info' }
  }
  return { label: 'Deterministic demo · dry-run', tone: 'neutral' }
}

function cardStatusPill(card: ReviewCardSummary): { label: string, tone: Tone } {
  if (card.state === 'decision_required') return { label: 'Awaiting decision', tone: 'warning' }
  if (card.runKind === 'bridge') {
    if (card.outboxStatus === 'confirmed') return { label: 'Delivered', tone: 'success' }
    if (card.outboxStatus === 'unknown') return { label: 'Outcome unknown', tone: 'warning' }
    if (card.outboxStatus === 'failed') return { label: 'Failed', tone: 'danger' }
    return { label: 'Delivery pending', tone: 'info' }
  }
  if (card.state === 'completed') return { label: 'Completed', tone: 'success' }
  if (card.state === 'blocked') return { label: 'Failed', tone: 'danger' }
  return { label: card.state, tone: 'neutral' }
}

function syncRunQueryParam(runId: string | null) {
  if (typeof window === 'undefined') return
  const url = new URL(window.location.href)
  if (runId) url.searchParams.set('run', runId)
  else url.searchParams.delete('run')
  const next = `${url.pathname}${url.search}${url.hash}`
  const current = `${window.location.pathname}${window.location.search}${window.location.hash}`
  if (next !== current) {
    window.history.replaceState(null, '', next)
  }
}

/** HACP artifacts link to the vendored schema in the public repo; the two
 * local execution receipts have no HACP schema and stay unlinked. */
const SCHEMA_LINKS: Record<string, string> = Object.fromEntries([
  'task-packet', 'review-finding', 'stop-response', 'human-decision', 'agent-report',
].map(kind => [kind, `https://github.com/joefeser/who-decides/blob/main/schemas/hacp/v0.1-draft/${kind}.schema.json`]))

export default function Console({ initialPrivateLocal = false }: { initialPrivateLocal?: boolean } = {}) {
  const [state, setState] = useState<ConsoleState | null>(null)
  const [signInRequired, setSignInRequired] = useState(false)
  const [choice, setChoice] = useState<string>('')
  const [rationale, setRationale] = useState('')
  const [submitting, setSubmitting] = useState(false)
  const [starting, setStarting] = useState(false)
  const [error, setError] = useState<string | null>(null)
  const [replaying, setReplaying] = useState(false)
  const [resetting, setResetting] = useState(false)
  const [openArtifact, setOpenArtifact] = useState<string | null>(null)
  const [artifactJson, setArtifactJson] = useState<string | null>(null)
  /** Generation token for artifact fetches: every new open, close, or run
   * change bumps it, so ANY response from a superseded request — including
   * a same-name request from before a run change — is dead on arrival
   * (review: request-identity, not name-identity). */
  const artifactRequestRef = useRef(0)
  /** Generation token incremented on explicit card switches / post-mutation
   * refreshes so stale in-flight background polls never overwrite a newer
   * card selection or mutation result. Background polls are serialized via
   * pollInFlightRef instead of incrementing this token, so a slow server
   * cannot starve updates by invalidating every overlapping poll. */
  const stateRequestRef = useRef(0)
  const pollInFlightRef = useRef(false)
  const selectedRunIdRef = useRef<string | null>(null)
  const choiceRef = useRef<HTMLFieldSetElement>(null)

  const refresh = useCallback(async (explicitRunId?: string | null, options?: { background?: boolean }) => {
    const isBackground = options?.background === true
    if (isBackground && pollInFlightRef.current) return
    if (isBackground) pollInFlightRef.current = true
    const targetRunId = explicitRunId !== undefined ? explicitRunId : selectedRunIdRef.current
    const requestToken = isBackground ? stateRequestRef.current : (stateRequestRef.current += 1)
    const controller = isBackground ? new AbortController() : undefined
    const timeoutId = controller ? setTimeout(() => controller.abort(), 10_000) : undefined
    try {
      const endpoint = targetRunId
        ? `/api/state?run=${encodeURIComponent(targetRunId)}`
        : '/api/state'
      let response = await fetch(endpoint, { cache: 'no-store', signal: controller?.signal })
      if (stateRequestRef.current !== requestToken) return
      if (response.status === 401) {
        // Private deployments require sign-in before returning any run evidence.
        setState(null)
        setSignInRequired(true)
        return
      }
      if ((response.status === 404 || response.status === 400) && targetRunId) {
        // The requested ?run= card is no longer active (e.g., reset or reopened);
        // clear the stale query parameter and fall back to the default active card.
        selectedRunIdRef.current = null
        syncRunQueryParam(null)
        response = await fetch('/api/state', { cache: 'no-store', signal: controller?.signal })
        if (stateRequestRef.current !== requestToken) return
        if (response.status === 401) {
          setState(null)
          setSignInRequired(true)
          return
        }
      }
      if (response.ok) {
        const next = await response.json() as ConsoleState
        if (stateRequestRef.current !== requestToken) return
        setSignInRequired(false)
        setState(next)
        if (next.runId) {
          if ((next.sessionCards?.length ?? 0) > 1 || selectedRunIdRef.current) {
            selectedRunIdRef.current = next.runId
            syncRunQueryParam(next.runId)
          }
        } else {
          selectedRunIdRef.current = null
          syncRunQueryParam(null)
        }
      }
    } catch (err) {
      if (!isBackground) throw err
    } finally {
      if (timeoutId !== undefined) clearTimeout(timeoutId)
      if (isBackground) pollInFlightRef.current = false
    }
  }, [])

  useEffect(() => {
    if (typeof window !== 'undefined') {
      const initialRun = new URLSearchParams(window.location.search).get('run')
      if (initialRun && initialRun.trim().length > 0 && initialRun.length <= 128) {
        selectedRunIdRef.current = initialRun
      }
    }
    void refresh(selectedRunIdRef.current)
  }, [refresh])

  useEffect(() => {
    setChoice('')
    setRationale('')
    setError(null)
    // Evidence belongs to the run that produced it: never carry an open
    // artifact panel across a run change, and kill any of its in-flight
    // fetches (review: misattribution).
    artifactRequestRef.current += 1
    setOpenArtifact(null)
    setArtifactJson(null)
  }, [state?.runId])

  function selectCard(runId: string) {
    if (submitting || replaying) return
    selectedRunIdRef.current = runId
    syncRunQueryParam(runId)
    setChoice('')
    setRationale('')
    setError(null)
    artifactRequestRef.current += 1
    setOpenArtifact(null)
    setArtifactJson(null)
    void refresh(runId)
  }

  // Watch mode is server-decided. While loading (state === null) the console
  // is conservatively read-only; the sign-in disclosure only renders once a
  // real state response confirms the visitor role.
  const readOnly = !state?.authenticated

  // Poll while anything can change under the viewer (RULING M3): operators
  // poll fast through active transitions; poll gently in `ready` so newly
  // arriving external bridge requests appear without a manual reload; in
  // multi-card sessions also refresh sessionCards gently while viewing
  // decision_required or completed cards; visitors poll slower in EVERY state.
  const pollIntervalMs = consolePollIntervalMs({
    signInRequired,
    readOnly,
    state: state?.state,
    multiCardBridge: state?.multiCardBridge,
    sessionCardCount: state?.sessionCards?.length,
  })

  useEffect(() => {
    if (pollIntervalMs === null) return
    const timer = setInterval(() => { void refresh(undefined, { background: true }) }, pollIntervalMs)
    return () => clearInterval(timer)
  }, [pollIntervalMs, refresh])

  useEffect(() => {
    if (state?.state === 'decision_required' && state?.authenticated) choiceRef.current?.focus()
  }, [state?.state, state?.authenticated])

  async function startRun() {
    if (starting) return
    if (state?.agentDispatchError) { setError(state.agentDispatchError); return }
    setStarting(true)
    setError(null)
    try {
      const response = await fetch('/api/run', { method: 'POST' })
      if (!response.ok) setError((await response.json()).error ?? 'RUN_FAILED')
      await refresh()
    } catch {
      setError('NETWORK_ERROR: could not reach the console server')
    } finally {
      setStarting(false)
    }
  }

  async function submitDecision(event: React.FormEvent) {
    event.preventDefault()
    if (!choice || rationale.trim().length === 0) return
    setSubmitting(true)
    setError(null)
    try {
      const response = await fetch('/api/decision', {
        method: 'POST',
        headers: { 'content-type': 'application/json' },
        body: JSON.stringify({ runId: state?.runId, choice, rationale, idempotencyKey: `console:${state?.runId}` }),
      })
      if (!response.ok) {
        const body = await response.json().catch(() => ({ error: 'UNKNOWN' }))
        if (response.status === 401) {
          // The session expired or was revoked mid-decision — refetch so the
          // console flips to watch mode and exposes operator sign-in.
          await refresh()
          return
        }
        setError(body.error ?? 'UNKNOWN')
        await refresh()
        return
      }
      await refresh()
    } catch {
      setError('NETWORK_ERROR: decision not recorded — check the server and retry (same choice is safe)')
    } finally {
      setSubmitting(false)
    }
  }

  async function attemptDuplicate() {
    setReplaying(true)
    try {
      const response = await fetch('/api/replay', { method: 'POST' })
      if (!response.ok) setError((await response.json()).error ?? 'PROBE_FAILED')
      await refresh()
    } catch {
      setError('NETWORK_ERROR: probe not recorded — check the server and retry')
    } finally {
      setReplaying(false)
    }
  }

  async function checkReopenedCard() {
    if (!state || replaying) return
    setReplaying(true)
    setError('')
    try {
      const response = await fetch('/api/bridge/reconcile', {
        method: 'POST',
        headers: { 'content-type': 'application/json' },
        body: JSON.stringify({ runId: state.runId }),
      })
      const body = await response.json()
      if (!response.ok) setError(body.error ?? 'REOPEN_OBSERVATION_FAILED')
      else if (typeof body.runId === 'string' && body.runId.length > 0) {
        selectedRunIdRef.current = body.runId
        syncRunQueryParam(body.runId)
        setChoice('')
        setRationale('')
        setError(null)
        artifactRequestRef.current += 1
        setOpenArtifact(null)
        setArtifactJson(null)
        await refresh(body.runId)
      } else {
        setChoice('')
        setRationale('')
        await refresh()
      }
    } catch {
      setError('CHOPIN_SNAPSHOT_UNAVAILABLE')
    } finally {
      setReplaying(false)
    }
  }

  /** Bridge duplicate-resume probe (P3): the same gate-proof as the native
   * panel, attributed to the real operator session via the resume route's
   * probe flag. The result is persisted on the run and rendered from
   * /api/state — never client-side narrative. */
  async function attemptDuplicateBridgeResume() {
    if (!state) return
    setReplaying(true)
    try {
      const response = await fetch('/api/bridge/resume', {
        method: 'POST',
        headers: { 'content-type': 'application/json' },
        credentials: 'include',
        body: JSON.stringify({ runId: state.runId, probe: true }),
      })
      if (!response.ok) setError((await response.json()).error ?? 'PROBE_FAILED')
      await refresh()
    } catch {
      setError('NETWORK_ERROR: probe not recorded — check the server and retry')
    } finally {
      setReplaying(false)
    }
  }

  async function resetConsole() {
    if (resetting) return
    setResetting(true)
    setError(null)
    try {
      const expectedRunIds = resetExpectedRunIds(state)
      const response = await fetch('/api/state', {
        method: 'DELETE',
        ...(expectedRunIds !== undefined
          ? {
              headers: { 'content-type': 'application/json' },
              body: JSON.stringify({ expectedRunIds }),
            }
          : {}),
      }).catch(() => null)
      if (!response?.ok) {
        if (response?.status === 401) {
          await refresh()
          return
        }
        const body = response ? await response.json().catch(() => ({ error: 'RESET_FAILED' })) : null
        setError(body?.error ?? 'RESET_NETWORK_ERROR')
        if (response) await refresh()
        return
      }
      selectedRunIdRef.current = null
      syncRunQueryParam(null)
      setChoice('')
      setRationale('')
      setError(null)
      artifactRequestRef.current += 1
      setOpenArtifact(null)
      setArtifactJson(null)
      await refresh(null)
    } finally {
      setResetting(false)
    }
  }

  async function toggleArtifact(name: string) {
    // Closing also supersedes: an in-flight response must not reopen the panel.
    const token = (artifactRequestRef.current += 1)
    if (openArtifact === name) { setOpenArtifact(null); setArtifactJson(null); return }
    setOpenArtifact(name)
    setArtifactJson(null)
    // Pin the request to the run this render is displaying: a reset between
    // render and response yields 409 RUN_CHANGED, never new-run evidence
    // under the old run's label.
    const runId = state?.runId
    try {
      const response = await fetch(`/api/artifacts/${encodeURIComponent(name)}?run=${encodeURIComponent(runId ?? '')}`, { cache: 'no-store' })
      // Read the body BEFORE re-checking the token: a slow download can
      // still be in flight when the viewer switches pills or the run
      // changes, and a guard run before the await would pass while the
      // body lands late (review P2).
      // Only a 404 means the evidence is absent; any other failure is a
      // broken evidence service and must not be reported as missing (review P2).
      const body = response.ok
        ? await response.text()
        : response.status === 404 ? 'ARTIFACT_NOT_FOUND' : `ARTIFACT_SERVICE_ERROR (HTTP ${response.status}) — the evidence store failed; this is not a claim that the artifact is missing`
      if (artifactRequestRef.current !== token) return // superseded; drop the stale body
      if (response.status === 409) { artifactRequestRef.current += 1; setOpenArtifact(null); setArtifactJson(null); return }
      setArtifactJson(body)
    } catch {
      if (artifactRequestRef.current === token) setArtifactJson('NETWORK_ERROR: could not load the artifact')
    }
  }

  function closeArtifact() {
    artifactRequestRef.current += 1
    setOpenArtifact(null)
    setArtifactJson(null)
  }

  async function signOut() {
    await fetch('/api/operator/logout', { method: 'POST' }).catch(() => null)
    setChoice('')
    setRationale('')
    await refresh()
  }

  const canSubmit = state?.state === 'decision_required' && choice !== '' && rationale.trim().length > 0 && !submitting

  // Operator-voiced copy ("waiting for you") must not address visitors who
  // cannot decide; revoice the one state that does.
  const visitorVoice = readOnly && state?.state === 'decision_required'
    ? { heading: 'Decision required — waiting for the operator', subheading: 'The agent stopped and asked a human to decide. Visitors watch; the operator decides.' }
    : null

  const stateRail = state ? STATE_RAIL_COLOR[state.state] : undefined
  const mode = state ? modeBadge(state) : null
  const isPrivateLocal = Boolean(state?.privateLocal ?? initialPrivateLocal)
  const sessionCards = state?.sessionCards ?? []
  const isMultiCardSession = sessionCards.length > 1
  const pendingCards = sessionCards.filter(card => card.state === 'decision_required')
  const decidedCardCount = sessionCards.length - pendingCards.length
  const currentCardIndex = state ? sessionCards.findIndex(card => card.runId === state.runId) : -1
  const nextPendingCard = currentCardIndex >= 0
    ? (sessionCards.slice(currentCardIndex + 1).find(card => card.state === 'decision_required')
      ?? sessionCards.slice(0, currentCardIndex).find(card => card.state === 'decision_required'))
    : pendingCards[0]
  const liveStateHref = state?.runId && isMultiCardSession
    ? `/api/state?run=${encodeURIComponent(state.runId)}`
    : '/api/state'

  return (
    <div className="min-h-screen bg-[var(--surface-canvas)] text-[var(--text-primary)]">
      {/* Shared top navigation bar — mirrors WITS & 88mphServer chrome */}
      <header className="sticky top-0 z-30 border-b border-[var(--border-subtle)] bg-[var(--surface-panel)]/95 backdrop-blur-xs">
        <div className="mx-auto flex w-full max-w-5xl flex-wrap items-center justify-between gap-x-4 gap-y-2 px-4 py-2.5 sm:px-6">
          <div className="flex flex-wrap items-center gap-x-3 gap-y-1.5">
            <span className="text-sm font-semibold tracking-tight text-[var(--text-primary)]">
              who decides?
            </span>
            <nav aria-label="Console navigation" className="flex items-center gap-1">
              <span
                aria-current="page"
                className="rounded-md bg-[var(--surface-elevated)] px-2.5 py-1 text-xs font-medium text-[var(--text-primary)]"
              >
                Console
              </span>
              <a
                href={liveStateHref}
                target="_blank"
                rel="noopener noreferrer"
                className="rounded-md px-2.5 py-1 text-xs font-medium text-[var(--text-muted)] transition-colors hover:text-[var(--text-primary)]"
              >
                Live JSON
              </a>
              {!isPrivateLocal && (
                <a
                  href="https://github.com/joefeser/who-decides"
                  target="_blank"
                  rel="noopener noreferrer"
                  className="rounded-md px-2.5 py-1 text-xs font-medium text-[var(--text-muted)] transition-colors hover:text-[var(--text-primary)]"
                >
                  GitHub
                </a>
              )}
            </nav>
          </div>

          <div className="flex items-center gap-2">
            {state && (
              <StatusPill tone={readOnly ? 'authority' : 'success'}>
                {readOnly ? 'Watch mode' : 'Operator'}
              </StatusPill>
            )}
            <ThemeToggle />
            {state && !readOnly && (
              <button
                type="button"
                onClick={signOut}
                className="wd-btn-secondary rounded-md px-2.5 py-1 text-xs font-medium focus-visible:outline-2 focus-visible:outline-offset-2 focus-visible:outline-[var(--accent-primary)]"
              >
                Sign out
              </button>
            )}
          </div>
        </div>
      </header>

      <main className="mx-auto max-w-5xl space-y-5 px-4 py-8 sm:px-6">
        {/* Page title header */}
        <div className="flex flex-wrap items-end justify-between gap-4">
          <div>
            <h1 className="text-2xl font-semibold tracking-tight text-[var(--text-primary)]">
              Decision Console
            </h1>
            <p className="mt-1 text-sm text-[var(--text-muted)]">
              {isPrivateLocal
                ? 'Local evidence and human decisions, retained across restarts.'
                : 'A Strands agent that works in the background and surfaces only when there is a real human decision.'}
            </p>
          </div>
          {state && mode && (
            <StatusPill tone={mode.tone}>{mode.label}</StatusPill>
          )}
        </div>

        {/* Context disclosure */}
        {!isPrivateLocal && (
        <details className="wd-panel group rounded-lg text-sm">
          <summary className="flex cursor-pointer list-none items-center justify-between gap-2 px-4 py-3 font-medium text-[var(--text-primary)] select-none hover:bg-[var(--surface-elevated)]/60">
            <span className="flex items-center gap-2">
              <span aria-hidden="true" className="text-xs text-[var(--text-muted)] transition-transform group-open:rotate-90">▸</span>
              <span>What am I looking at?</span>
            </span>
            <span className="text-xs font-normal text-[var(--text-muted)]">How the gate works</span>
          </summary>
          <div className="space-y-2.5 border-t border-[var(--border-subtle)] px-4 py-3.5 leading-relaxed text-[var(--text-body)]">
            <p>
              A Strands agent works a bounded job in the background — here, a dependency security
              patch with one genuine judgment call. When it reaches a decision that belongs to a
              human, it stops and emits a <strong className="font-semibold text-[var(--text-primary)]">typed decision request</strong> (question,
              evidence, tradeoff), and nothing executes until a person approves with a written
              rationale.
            </p>
            <p>
              You are seeing the console&rsquo;s current run in <strong className="font-semibold text-[var(--text-primary)]">watch mode</strong>: the
              state, receipts, and artifacts are live server data (the same JSON is served at{' '}
              <code className="rounded border border-[var(--border-subtle)] bg-[var(--surface-elevated)] px-1.5 py-0.5 font-mono text-xs text-[var(--tone-info-text)]">
                GET /api/state
              </code>), but starting runs and deciding require the operator passcode.
            </p>
            <p>
              The loop, end to end: run &rarr; typed decision request &rarr; the agent halts &rarr;
              a human decides &rarr; resume executes only the approved branch &rarr; receipts prove
              the decision was consumed exactly once. Sign in below to run it yourself — locally,
              the whole demo is reproducible from the repo&rsquo;s README Quickstart.
            </p>
          </div>
        </details>
        )}

        {!state ? (
          signInRequired ? (
            <OperatorSignIn onSignedIn={refresh} privateLocal={isPrivateLocal} />
          ) : (
            <section className="wd-panel rounded-xl px-6 py-8" aria-live="polite">
              <p className="text-sm text-[var(--text-muted)]">Loading console…</p>
            </section>
          )
        ) : (
          <>
            {isMultiCardSession && (
              <nav
                aria-label="Review session cards"
                className="wd-panel rounded-xl px-5 py-4"
              >
                <div className="flex flex-wrap items-center justify-between gap-2">
                  <div className="flex flex-wrap items-baseline gap-x-2 gap-y-0.5">
                    <h2 className="text-sm font-semibold text-[var(--text-primary)]">
                      Review session
                    </h2>
                    <span className="text-xs text-[var(--text-muted)]">
                      · {decidedCardCount} of {sessionCards.length} decided
                    </span>
                  </div>
                  <StatusPill tone={pendingCards.length > 0 ? 'warning' : 'success'}>
                    {pendingCards.length > 0
                      ? `${pendingCards.length} awaiting decision`
                      : 'All cards decided'}
                  </StatusPill>
                </div>

                <ol className="mt-3 grid gap-2 sm:grid-cols-2">
                  {sessionCards.map((card, index) => {
                    const isActive = card.runId === state.runId
                    const pill = cardStatusPill(card)
                    const labelText = card.question ?? card.runId
                    return (
                      <li key={card.runId}>
                        <button
                          type="button"
                          onClick={() => selectCard(card.runId)}
                          disabled={submitting || replaying}
                          aria-current={isActive ? 'step' : undefined}
                          className={`flex w-full cursor-pointer flex-col gap-1.5 rounded-lg border px-3.5 py-2.5 text-left transition-colors focus-visible:outline-2 focus-visible:outline-offset-2 focus-visible:outline-[var(--accent-primary)] disabled:cursor-not-allowed disabled:opacity-60 ${
                            isActive
                              ? 'border-[var(--accent-primary)] bg-[var(--surface-elevated)] ring-1 ring-[var(--accent-primary)]'
                              : 'border-[var(--border-subtle)] bg-[var(--surface-canvas)] hover:border-[var(--border-strong)] hover:bg-[var(--surface-elevated)]'
                          }`}
                        >
                          <div className="flex w-full flex-wrap items-center justify-between gap-2">
                            <span className="flex min-w-0 items-center gap-1.5">
                              <span className="inline-flex h-5 min-w-5 shrink-0 items-center justify-center rounded bg-[var(--surface-panel)] px-1 font-mono text-[11px] font-semibold text-[var(--text-primary)]">
                                {index + 1}
                              </span>
                              {card.coordination?.questionId && (
                                <span
                                  title={card.coordination.questionId}
                                  className="truncate font-mono text-[11px] text-[var(--text-muted)]"
                                >
                                  {card.coordination.questionId}
                                </span>
                              )}
                            </span>
                            <StatusPill tone={pill.tone}>{pill.label}</StatusPill>
                          </div>
                          <span
                            title={labelText}
                            className="line-clamp-2 text-xs font-medium leading-snug text-[var(--text-primary)]"
                          >
                            {labelText}
                          </span>
                        </button>
                      </li>
                    )
                  })}
                </ol>
              </nav>
            )}

            {/* Primary state card — neutral 3-step elevation with crisp semantic left rail */}
            <section
              aria-live="polite"
              style={stateRail ? { borderLeftWidth: '3px', borderLeftColor: stateRail } : undefined}
              className="wd-panel rounded-xl"
            >
              {/* State card header */}
              <div className="border-b border-[var(--border-subtle)] px-6 py-4">
                <div className="flex flex-wrap items-start justify-between gap-3">
                  <div>
                    <h2 className="text-lg font-semibold tracking-tight text-[var(--text-primary)]" role="status">
                      {visitorVoice?.heading ?? state.heading}
                    </h2>
                    <p className="mt-1 text-sm text-[var(--text-body)]">
                      {visitorVoice?.subheading ?? state.subheading}
                    </p>
                  </div>
                  <StatusPill tone={STATE_TONE_KEY[state.state]} mono>
                    {state.state}
                  </StatusPill>
                </div>
                {state.runKind === 'bridge' && (
                  <p className="mt-2 font-mono text-xs text-[var(--text-muted)]">
                    Bridge run · external decision request · non-HACP (who-decides bridge schemas)
                  </p>
                )}
              </div>

              {/* State card body */}
              <div className="space-y-5 px-6 py-5">
                {/* Visitors read the read-only frame BEFORE the state it describes —
                    the state cards below (decision request, receipts) are things they
                    are watching, not things addressed to them (live-demo QA). */}
                {readOnly && (
                  <div
                    role="note"
                    style={{ borderLeftWidth: '3px', borderLeftColor: 'var(--tone-warning-rail)' }}
                    className="wd-elevated rounded-lg px-4 py-3 text-sm"
                  >
                    <div className="text-[11px] font-semibold uppercase tracking-wider text-[var(--tone-warning-text)]">
                      Read-only watch mode
                    </div>
                    <p className="mt-0.5 text-[var(--text-body)]">
                      You&rsquo;re watching this console in read-only mode — decisions belong to the operator.
                      Sign in below to run the demo yourself.
                    </p>
                  </div>
                )}

                {state.state === 'ready' && (
                  <div className="space-y-4">
                    <p className="text-sm leading-relaxed text-[var(--text-body)]">
                      The demo seeds a bounded task packet: a security patch whose runtime floor moves —
                      a real judgment call the agent cannot own.
                    </p>
                    {!readOnly && (
                      <div className="flex flex-wrap items-center gap-3 pt-1">
                        <button
                          type="button"
                          onClick={startRun}
                          disabled={starting}
                          className="wd-btn-primary rounded-lg px-5 py-2.5 text-sm font-medium focus-visible:outline-2 focus-visible:outline-offset-2 focus-visible:outline-[var(--accent-primary)] disabled:cursor-not-allowed disabled:opacity-40"
                        >
                          {starting ? 'Starting…' : 'Run the demo'}
                        </button>
                        <p className="text-xs text-[var(--text-muted)]">
                          One click starts invocation A. It never preselects your decision.
                        </p>
                      </div>
                    )}
                  </div>
                )}

                {state.state === 'running' && (
                  <div className="space-y-4">
                    <p className="font-mono text-xs text-[var(--text-muted)]">
                      invocation A · <span className="text-[var(--text-body)]">{state.invocationA}</span>
                    </p>
                    <ol className="space-y-2" aria-label="Run milestones">
                      {state.milestones.map(m => (
                        <li
                          key={m.label}
                          className="wd-elevated flex items-baseline gap-3 rounded-lg px-4 py-2.5"
                        >
                          <span className="w-20 shrink-0 font-mono text-xs font-medium uppercase tracking-wide text-[var(--tone-active-text)]">
                            {m.label}
                          </span>
                          <span className="text-sm text-[var(--text-body)]">{m.detail}</span>
                        </li>
                      ))}
                    </ol>
                  </div>
                )}

                {state.state === 'blocked' && (
                  <div className="space-y-3">
                    <div
                      role="alert"
                      style={{ borderLeftWidth: '3px', borderLeftColor: 'var(--tone-danger-rail)' }}
                      className="wd-elevated rounded-lg px-4 py-3 text-sm text-[var(--tone-danger-text)]"
                    >
                      {state.agent?.error ?? state.agent?.result?.result?.status ?? 'The live run could not be confirmed.'}
                    </div>
                    {!readOnly && (
                      <button
                        type="button"
                        onClick={resetConsole}
                        disabled={resetting}
                        className="wd-btn-secondary rounded-lg px-4 py-2 text-xs font-medium disabled:opacity-40"
                      >
                        {resetting ? 'Archiving…' : 'Archive stopped run'}
                      </button>
                    )}
                  </div>
                )}

                {state.state === 'decision_required' && state.decisionRequest && (
                  <div className="space-y-5">
                    {state.runKind === 'bridge' ? (
                      <p className="font-mono text-xs text-[var(--text-muted)]">
                        bridge run · request from {state.decisionRequest.sourceSystem} — held for your decision. No fixture scenario, no invocation A.
                      </p>
                    ) : (
                      <p className="font-mono text-xs text-[var(--text-muted)]">
                        invocation A · <span className="text-[var(--text-body)]">{state.invocationA}</span> — ended. No PR created.
                      </p>
                    )}

                    {/* Decision request highlight card — left-accent gold rail */}
                    <div
                      style={{ borderLeftWidth: '3px', borderLeftColor: 'var(--tone-warning-rail)' }}
                      className="wd-elevated space-y-2.5 rounded-lg p-4"
                    >
                      <div className="text-[11px] font-semibold uppercase tracking-wider text-[var(--tone-warning-text)]">
                        Decision request
                      </div>
                      <h3 className="text-base font-semibold text-[var(--text-primary)]">
                        {state.decisionRequest.question}
                      </h3>
                      {state.decisionRequest.humanTerms && (
                        <p className="text-sm leading-relaxed text-[var(--text-body)]">
                          {state.decisionRequest.humanTerms}
                        </p>
                      )}
                      {state.decisionRequest.whoIsAffected && (
                        <p className="text-sm font-medium text-[var(--tone-warning-text)]">
                          Who is affected: {state.decisionRequest.whoIsAffected}
                        </p>
                      )}
                      <div className="flex flex-wrap items-center gap-x-4 gap-y-1 pt-0.5 font-mono text-xs text-[var(--text-muted)]">
                        {state.runKind === 'bridge' && state.decisionRequest.contextRefs && (
                          <span>context: {state.decisionRequest.contextRefs.join(' · ')}</span>
                        )}
                        {state.decisionRequest.tradeoffFindingId && (
                          <span>evidence: {state.decisionRequest.tradeoffFindingId}</span>
                        )}
                      </div>
                    </div>

                    {!readOnly && (
                      <form onSubmit={submitDecision} className="space-y-5">
                        <fieldset ref={choiceRef} tabIndex={-1} className="space-y-2 focus:outline-none" aria-label="Your decision">
                          <legend className="mb-2 text-sm font-medium text-[var(--text-primary)]">
                            Your decision — nothing is selected for you:
                          </legend>
                          {state.decisionRequest.options.map(option => (
                            <label
                              key={option.id}
                              className="wd-elevated flex cursor-pointer items-center gap-3 rounded-lg px-4 py-3 transition-colors hover:border-[var(--border-strong)] has-checked:border-[var(--accent-primary)] has-checked:ring-1 has-checked:ring-[var(--accent-primary)]"
                            >
                              <input
                                type="radio"
                                name="decision"
                                value={option.id}
                                checked={choice === option.id}
                                onChange={() => setChoice(option.id)}
                                className="h-4 w-4 accent-[var(--accent-primary)]"
                              />
                              <span className="text-sm font-medium text-[var(--text-primary)]">{option.label}</span>
                              {option.label !== option.id && (
                                <span className="font-mono text-xs text-[var(--text-muted)]">{option.id}</span>
                              )}
                            </label>
                          ))}
                        </fieldset>

                        <div>
                          <label htmlFor="rationale" className="mb-1.5 block text-sm font-medium text-[var(--text-primary)]">
                            Rationale <span className="font-normal text-[var(--text-muted)]">(required — recorded on the decision artifact)</span>
                          </label>
                          <textarea
                            id="rationale"
                            value={rationale}
                            onChange={e => setRationale(e.target.value)}
                            rows={3}
                            className="w-full rounded-lg border border-[var(--border-strong)] bg-[var(--surface-canvas)] px-3.5 py-2.5 text-sm text-[var(--text-primary)] placeholder:text-[var(--text-muted)] focus-visible:border-[var(--accent-primary)] focus-visible:outline-none focus-visible:ring-1 focus-visible:ring-[var(--accent-primary)]"
                            placeholder="Why this call is yours and why you chose it"
                          />
                        </div>

                        {error && (
                          <p
                            role="alert"
                            style={TONE_BADGE_STYLE.danger}
                            className="rounded-md border px-3 py-2 text-xs font-medium"
                          >
                            Stopped: {error}
                          </p>
                        )}

                        <button
                          type="submit"
                          disabled={!canSubmit}
                          className="wd-btn-primary rounded-lg px-5 py-2.5 text-sm font-medium focus-visible:outline-2 focus-visible:outline-offset-2 focus-visible:outline-[var(--accent-primary)] disabled:cursor-not-allowed disabled:opacity-40"
                        >
                          {submitting ? 'Recording decision…' : 'Record decision'}
                        </button>
                      </form>
                    )}
                  </div>
                )}

                {state.state === 'resuming' && (
                  <div className="space-y-4">
                    <div
                      role="status"
                      style={{ borderLeftWidth: '3px', borderLeftColor: 'var(--tone-info-rail)' }}
                      className="wd-elevated rounded-lg px-4 py-3 text-sm text-[var(--tone-info-text)]"
                    >
                      <span className="animate-pulse">
                        {state.runKind === 'bridge'
                          ? (state.privateLocal
                              ? (state.outbox.length > 0 && state.outbox.every(op => op.status === 'confirmed')
                                  ? 'Your answer is recorded in Chopin. This does not authorize implementation execution.'
                                  : 'Decision recorded — delivery awaits confirmation.')
                              : 'Decision recorded — outbound dispatch is held for the outbox. Nothing completes on wall-clock.')
                          : 'Starting new invocation… claiming the decision exactly once…'}
                      </span>
                    </div>

                    {state.runKind === 'bridge' && state.outbox.length > 0 && (
                      <ul className="space-y-2" aria-label="Outbound operations">
                        {state.outbox.map(op => {
                          const opTone: Tone = op.status === 'confirmed'
                            ? 'success'
                            : op.status === 'unknown'
                              ? 'warning'
                              : op.status === 'failed'
                                ? 'danger'
                                : 'neutral'
                          return (
                            <li
                              key={op.opKey}
                              className="wd-elevated flex flex-wrap items-center justify-between gap-2 rounded-lg px-4 py-2.5 font-mono text-xs"
                            >
                              <span className="text-[var(--text-body)]">
                                <span className="text-[var(--tone-info-text)]">{op.kind}</span>
                                {' → '}{op.targetSystem}
                              </span>
                              <span className="flex items-center gap-2">
                                <StatusPill tone={opTone} mono>{op.status}</StatusPill>
                                {op.status === 'unknown' && (
                                  <span className="text-[var(--tone-warning-text)]">(outcome unknown — retained, never guessed)</span>
                                )}
                              </span>
                            </li>
                          )
                        })}
                      </ul>
                    )}

                    {state.privateLocal && state.runKind === 'bridge' && state.outbox.length > 0
                      && state.outbox.every(op => op.status === 'confirmed')
                      && !readOnly && (
                      <div className="wd-elevated space-y-3 rounded-lg p-4">
                        <div>
                          <h3 className="text-sm font-semibold text-[var(--text-primary)]">
                            Answer delivered to Chopin
                          </h3>
                          <p className="mt-0.5 text-xs text-[var(--text-muted)]">
                            To reconsider, reopen the card in Chopin&rsquo;s Decisions tab. Your previous answer remains in history.
                          </p>
                        </div>
                        <button
                          type="button"
                          onClick={checkReopenedCard}
                          disabled={replaying}
                          className="wd-btn-secondary rounded-lg px-4 py-2 text-xs font-medium disabled:opacity-40"
                        >
                          {replaying ? 'Checking…' : 'Check reopened card'}
                        </button>
                      </div>
                    )}

                    {isMultiCardSession && nextPendingCard && (
                      <div className="wd-elevated flex flex-wrap items-center justify-between gap-3 rounded-lg px-4 py-3">
                        <div className="min-w-0">
                          <p className="text-xs font-semibold text-[var(--text-primary)]">
                            {pendingCards.length} pending {pendingCards.length === 1 ? 'card' : 'cards'} remaining in this review session
                          </p>
                          <p className="mt-0.5 truncate text-xs text-[var(--text-muted)]">
                            Next: {nextPendingCard.question ?? nextPendingCard.runId}
                          </p>
                        </div>
                        <button
                          type="button"
                          onClick={() => selectCard(nextPendingCard.runId)}
                          className="wd-btn-primary shrink-0 rounded-lg px-4 py-2 text-xs font-medium focus-visible:outline-2 focus-visible:outline-offset-2 focus-visible:outline-[var(--accent-primary)]"
                        >
                          Next pending card →
                        </button>
                      </div>
                    )}

                    {!state.privateLocal && state.runKind === 'bridge' && state.outbox.length > 0
                      && state.outbox.every(op => op.status === 'confirmed')
                      && (state.replayProbe || !readOnly) && (
                      <div className="wd-elevated space-y-3 rounded-lg p-4">
                        <div>
                          <h3 className="text-sm font-semibold text-[var(--text-primary)]">
                            Prove the gate: attempt a duplicate resume
                          </h3>
                          <p className="mt-0.5 text-xs text-[var(--text-muted)]">
                            A second resume must not execute the answer twice — it must return the original settle, with no second effect.
                          </p>
                        </div>
                        {!readOnly && (
                          <button
                            type="button"
                            onClick={attemptDuplicateBridgeResume}
                            disabled={replaying}
                            className="wd-btn-secondary rounded-lg px-4 py-2 text-xs font-medium disabled:opacity-40"
                          >
                            {replaying ? 'Attempting…' : 'Attempt duplicate resume'}
                          </button>
                        )}
                        {state.replayProbe && (
                          <p
                            role="alert"
                            style={state.replayProbe.result.startsWith('REJECTED') ? TONE_BADGE_STYLE.success : TONE_BADGE_STYLE.danger}
                            className="rounded-md border px-3 py-2 font-mono text-xs"
                          >
                            {state.replayProbe.result} — {state.replayProbe.detail}
                          </p>
                        )}
                      </div>
                    )}

                    {canResetResolvedBridgeRun(state) && (
                      <div className="flex flex-wrap items-center justify-between gap-3 border-t border-[var(--border-subtle)] pt-4">
                        <p className="text-xs text-[var(--text-muted)]">
                          {isMultiCardSession
                            ? 'All bridge deliveries in this session have resolved. Archive to clear the console for new requests (audit records are retained).'
                            : 'Delivery has resolved. Archive this bridge run to accept the next external request (audit records are retained).'}
                        </p>
                        <button
                          type="button"
                          onClick={resetConsole}
                          disabled={resetting}
                          className="wd-btn-secondary shrink-0 rounded-lg px-3.5 py-1.5 text-xs font-medium disabled:opacity-40"
                        >
                          {resetting
                            ? 'Archiving…'
                            : isMultiCardSession
                              ? 'Archive session'
                              : 'Archive bridge run'}
                        </button>
                      </div>
                    )}
                  </div>
                )}

                {error && state.state !== 'decision_required' && (
                  <p
                    role="alert"
                    style={TONE_BADGE_STYLE.danger}
                    className="rounded-md border px-3 py-2 text-xs font-medium"
                  >
                    {error}
                  </p>
                )}

                {state.agentDispatchError && (
                  <p
                    role="alert"
                    style={TONE_BADGE_STYLE.danger}
                    className="rounded-md border px-3 py-2 text-xs font-medium"
                  >
                    {state.agentDispatchError}
                  </p>
                )}

                {state.state === 'completed' && (
                  <div className="space-y-5">
                    <p className="font-mono text-xs text-[var(--text-muted)]">
                      run <span className="text-[var(--text-body)]">{state.runId}</span> · started {state.startedAt ?? '—'} · completed {state.completedAt ?? '—'} — live server state at{' '}
                      <a
                        href="/api/state"
                        target="_blank"
                        rel="noopener noreferrer"
                        className="text-[var(--link-color)] underline underline-offset-2"
                      >
                        GET /api/state
                      </a>
                    </p>

                    {/* 2-column proof grid */}
                    <div className="grid gap-4 sm:grid-cols-2">
                      <div className="wd-elevated flex flex-col justify-between space-y-2.5 rounded-lg p-4">
                        <div>
                          <div className="flex items-center justify-between gap-2">
                            <h3 className="text-xs font-semibold uppercase tracking-wider text-[var(--tone-success-text)]">
                              Consumption receipt
                            </h3>
                            <StatusPill tone="success">claimed once</StatusPill>
                          </div>
                          <dl className="mt-3 space-y-2 font-mono text-xs">
                            <div>
                              <dt className="text-[11px] text-[var(--text-muted)]">Receipt ID</dt>
                              <dd className="break-all text-[var(--text-primary)]">{state.consumption?.receiptId}</dd>
                            </div>
                            <div>
                              <dt className="text-[11px] text-[var(--text-muted)]">Decision digest</dt>
                              <dd className="break-all text-[var(--text-muted)]">{state.consumption?.decisionDigest}</dd>
                            </div>
                            <div>
                              <dt className="text-[11px] text-[var(--text-muted)]">Bound invocation</dt>
                              <dd className="break-all text-[var(--text-body)]">{state.consumption?.successorInvocationId}</dd>
                            </div>
                          </dl>
                        </div>
                      </div>

                      <div className="wd-elevated space-y-2.5 rounded-lg p-4">
                        <div className="flex flex-wrap items-center justify-between gap-2">
                          <h3 className="text-xs font-semibold uppercase tracking-wider text-[var(--tone-success-text)]">
                            Effect — {state.effect?.mode}
                          </h3>
                          <StatusPill tone="authority">no external mutation</StatusPill>
                        </div>
                        <p className="text-sm text-[var(--text-body)]">
                          <span className="font-mono font-medium text-[var(--text-primary)]">{state.effect?.effect}</span>
                          {' · exact payload prepared'}
                        </p>
                        <pre className="max-h-36 overflow-auto whitespace-pre-wrap break-words rounded-md border border-[var(--border-subtle)] bg-[var(--surface-canvas)] p-2.5 font-mono text-[11px] leading-relaxed text-[var(--text-body)]">
                          {JSON.stringify(state.effect?.exactPayload, null, 2)}
                        </pre>
                      </div>
                    </div>

                    {/* Recorded human decision */}
                    {state.decision && (
                      <div className="wd-elevated flex flex-wrap items-baseline gap-x-2.5 gap-y-1 rounded-lg px-4 py-3 text-sm">
                        <span className="text-xs font-semibold uppercase tracking-wider text-[var(--text-muted)]">
                          Recorded decision
                        </span>
                        <StatusPill tone="info" mono>{state.decision.choice}</StatusPill>
                        <span className="text-[var(--text-body)]">“{state.decision.rationale}”</span>
                      </div>
                    )}

                    {/* Validated artifacts */}
                    <div className="space-y-2.5">
                      <div className="flex flex-wrap items-baseline justify-between gap-2">
                        <h3 className="text-sm font-semibold text-[var(--text-primary)]">
                          Artifacts — HACP records &amp; execution receipts
                        </h3>
                        <span className="text-xs text-[var(--text-muted)]">
                          Select any artifact to inspect validated JSON
                        </span>
                      </div>
                      <ul className="flex flex-wrap gap-2">
                        {state.artifacts.map(a => {
                          const active = openArtifact === a.name
                          const tone: Tone = a.valid ? 'success' : 'danger'
                          return (
                            <li
                              key={a.name}
                              style={active ? { borderColor: 'var(--accent-primary)' } : { borderColor: TONE_BADGE_STYLE[tone].borderColor }}
                              className="inline-flex items-center overflow-hidden rounded-md border text-xs"
                            >
                              <button
                                type="button"
                                onClick={() => { void toggleArtifact(a.name) }}
                                aria-expanded={active}
                                style={active
                                  ? { backgroundColor: 'var(--accent-primary)', color: 'var(--accent-primary-foreground)' }
                                  : { backgroundColor: TONE_BADGE_STYLE[tone].backgroundColor, color: TONE_BADGE_STYLE[tone].color }}
                                className="cursor-pointer px-2.5 py-1 font-mono font-medium transition-opacity hover:opacity-90"
                              >
                                {a.name} {a.valid ? '✓' : '✗'}
                              </button>
                              {SCHEMA_LINKS[a.kind] && (
                                <a
                                  href={SCHEMA_LINKS[a.kind]}
                                  target="_blank"
                                  rel="noopener noreferrer"
                                  title="the JSON Schema this artifact validates against (vendored in the repo)"
                                  className="border-l border-[var(--border-subtle)] bg-[var(--surface-elevated)] px-2 py-1 text-[11px] text-[var(--link-color)] hover:underline"
                                >
                                  schema↗
                                </a>
                              )}
                            </li>
                          )
                        })}
                      </ul>

                      {openArtifact && (
                        <div className="rounded-lg border border-[var(--border-strong)] bg-[var(--surface-canvas)]">
                          <div className="flex flex-wrap items-center justify-between gap-2 border-b border-[var(--border-subtle)] px-3.5 py-2">
                            <p className="font-mono text-xs text-[var(--text-muted)]">
                              <span className="font-medium text-[var(--text-primary)]">{openArtifact}</span>
                              {' · '}run {state.runId} ·{' '}
                              <a
                                href={`/api/artifacts/${encodeURIComponent(openArtifact)}?run=${encodeURIComponent(state.runId)}`}
                                target="_blank"
                                rel="noopener noreferrer"
                                className="text-[var(--link-color)] underline underline-offset-2"
                              >
                                GET /api/artifacts/{openArtifact}
                              </a>
                            </p>
                            <button
                              type="button"
                              onClick={closeArtifact}
                              className="text-xs font-medium text-[var(--text-muted)] hover:text-[var(--text-primary)]"
                            >
                              Close
                            </button>
                          </div>
                          <pre className="max-h-72 overflow-auto p-3.5 font-mono text-[11px] leading-relaxed text-[var(--text-body)]">
                            {artifactJson ?? 'loading…'}
                          </pre>
                        </div>
                      )}
                    </div>

                    {/* Gate proof: duplicate resume probe */}
                    {(state.replayProbe || !readOnly) && (
                      <div className="wd-elevated space-y-3 rounded-lg p-4">
                        <div className="flex flex-wrap items-start justify-between gap-3">
                          <div>
                            <h3 className="text-sm font-semibold text-[var(--text-primary)]">
                              Prove the gate: attempt a duplicate resume
                            </h3>
                            <p className="mt-0.5 text-xs text-[var(--text-muted)]">
                              A second invocation tries to claim the same decision. It must fail closed.
                            </p>
                          </div>
                          {!readOnly && (
                            <button
                              type="button"
                              onClick={attemptDuplicate}
                              disabled={replaying}
                              className="wd-btn-secondary shrink-0 rounded-lg px-3.5 py-1.5 text-xs font-medium disabled:opacity-40"
                            >
                              {replaying ? 'Attempting…' : 'Attempt duplicate resume'}
                            </button>
                          )}
                        </div>
                        {state.replayProbe && (
                          <p
                            role="alert"
                            style={TONE_BADGE_STYLE.danger}
                            className="rounded-md border px-3 py-2 font-mono text-xs"
                          >
                            {state.replayProbe.result} — {state.replayProbe.detail}
                          </p>
                        )}
                      </div>
                    )}

                    {!readOnly && (
                      <div className="flex items-center justify-end border-t border-[var(--border-subtle)] pt-4">
                        <button
                          type="button"
                          onClick={resetConsole}
                          disabled={resetting}
                          className="wd-btn-secondary rounded-lg px-3.5 py-1.5 text-xs font-medium disabled:opacity-40"
                        >
                          {resetting ? 'Resetting…' : 'Reset demo'}
                        </button>
                      </div>
                    )}
                  </div>
                )}
              </div>
            </section>

            {/* Run record — separate panel card derived strictly from receipt-backed fields */}
            <section className="wd-panel rounded-xl px-6 py-5" aria-label="Run record">
              <div className="mb-3 flex flex-wrap items-baseline justify-between gap-2">
                <div>
                  <h3 className="text-sm font-semibold text-[var(--text-primary)]">
                    Run record — what happened, when
                  </h3>
                  <p className="mt-0.5 text-xs text-[var(--text-muted)]">
                    Derived strictly from receipts and timestamps in{' '}
                    <code className="font-mono text-[var(--text-body)]">GET /api/state</code> — no client-side narrative.
                  </p>
                </div>
                {state.runId && (
                  <span className="font-mono text-xs text-[var(--text-muted)]">run {state.runId}</span>
                )}
              </div>

              {/* Every row renders ONLY when its receipt-backed field exists: the box
                  never asserts an event before the record does (review), and always
                  ends with the run's current state so viewers see what's pending. */}
              <ol className="space-y-1.5 font-mono text-xs">
                {state.startedAt && (
                  <li className="flex flex-wrap gap-x-2 text-[var(--text-body)]">
                    <span className="shrink-0 text-[var(--text-muted)]">{clockOf(state.startedAt)}</span>
                    <span>
                      · {state.runKind === 'bridge'
                          ? 'decision request received'
                          : `invocation A started (${invocationAId(state)})`}
                    </span>
                  </li>
                )}
                {state.decision && (
                  <li className="flex flex-wrap gap-x-2 text-[var(--text-body)]">
                    <span className="shrink-0 text-[var(--text-muted)]">{clockOf(state.decision.decidedAt)}</span>
                    <span>· human decision recorded: <span className="text-[var(--text-primary)]">{state.decision.choice}</span> — “{state.decision.rationale}”</span>
                  </li>
                )}
                {state.consumption && (
                  <li className="flex flex-wrap gap-x-2 text-[var(--text-body)]">
                    <span className="shrink-0 text-[var(--text-muted)]">{clockOf(state.consumption.claimedAt)}</span>
                    <span>· decision claimed exactly once → {state.consumption.successorInvocationId} (receipt {state.consumption.receiptId})</span>
                  </li>
                )}
                {state.completedAt && (
                  <li className="flex flex-wrap gap-x-2 text-[var(--text-body)]">
                    <span className="shrink-0 text-[var(--text-muted)]">{clockOf(state.completedAt)}</span>
                    <span>· approved branch executed; run completed{state.invocationB ? ` (${state.invocationB})` : ''}</span>
                  </li>
                )}
                {state.replayProbe && (
                  <li className="text-[var(--tone-danger-text)]">
                    · duplicate resume probe: {state.replayProbe.result} — {state.replayProbe.detail}
                  </li>
                )}
                <li className="text-[var(--text-muted)]">
                  · current state: {state.state}{state.state !== 'completed' && state.state !== 'ready' ? ' — pending' : ''}
                  {state.state === 'ready' ? ' — nothing has happened yet' : ''}
                </li>
              </ol>
            </section>

            {/* The sign-in card belongs to the page, not to any run state —
                rendering it inside the state card made it read as part of the
                completed-run panel (live-demo QA). */}
            {readOnly && <OperatorSignIn onSignedIn={refresh} privateLocal={isPrivateLocal} />}
          </>
        )}

        <footer className="flex flex-wrap items-center justify-between gap-2 border-t border-[var(--border-subtle)] pt-4 text-xs text-[var(--text-muted)]">
          <span>
            {isPrivateLocal
              ? 'Private local console · decisions and delivery receipts are recorded separately'
              : state?.runKind === 'bridge'
                ? 'Bridge records validate against who-decides bridge schemas · outbox-gated dispatch'
                : 'Artifacts validate against HACP v0.1-draft JSON Schemas · dry-run effects only · no external mutation'}
          </span>
          <span className="font-mono">who-decides</span>
        </footer>
      </main>
    </div>
  )
}
