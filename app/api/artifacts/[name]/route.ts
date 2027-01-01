import { NextRequest, NextResponse } from 'next/server'
import engine from '../../../../src/server/state'
import { evidenceAccessDenied } from '../../../../src/server/evidence-access'

/** Watch-mode evidence surface: the persisted artifact JSON for the current
 * run, pretty-printed. Public only in demo mode; private-local requires operator authentication. These are the receipts the demo
 * claims to show; a judge diffing them against the vendored schemas is the
 * intended use.
 *
 * `?run=<id>` pins the request to the run the VIEWER is looking at. The
 * run-mismatch check runs BEFORE the absence check: a viewer on a stale
 * completed run asking for an artifact the (new, still-running) current run
 * has not persisted yet must hear RUN_CHANGED — not a false claim that the
 * evidence they saw is missing (review: ordering). Unknown names 404. */
export async function GET(request: NextRequest, { params }: { params: Promise<{ name: string }> }) {
  const denied = await evidenceAccessDenied(request)
  if (denied) return denied
  const { name } = await params
  const searchParams = request.nextUrl?.searchParams ?? new URL(request.url).searchParams
  const hasRunParam = searchParams.has('run')
  const expectedRun = searchParams.get('run')
  if (hasRunParam && (!expectedRun || expectedRun.trim().length === 0 || expectedRun.length > 128)) {
    return NextResponse.json({ ok: false, error: 'INVALID_RUN_ID' }, { status: 400 })
  }
  const artifact = await engine.getArtifact(name, hasRunParam ? expectedRun! : undefined)
  if (artifact === undefined) {
    return NextResponse.json({ ok: false, error: 'ARTIFACT_NOT_FOUND' }, { status: 404 })
  }
  if (hasRunParam && expectedRun !== artifact.runId) {
    return NextResponse.json({ ok: false, error: 'RUN_CHANGED' }, { status: 409 })
  }
  if (artifact.json === undefined) {
    return NextResponse.json({ ok: false, error: 'ARTIFACT_NOT_FOUND' }, { status: 404 })
  }
  return new NextResponse(JSON.stringify(JSON.parse(artifact.json), null, 2), {
    headers: { 'content-type': 'application/json', 'cache-control': 'no-store' },
  })
}
