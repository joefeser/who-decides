/** Real browser + HTTP + app restart check. Only children created here are stopped. */
import assert from 'node:assert/strict'
import { spawn, execFileSync } from 'node:child_process'
import { once } from 'node:events'
import { mkdirSync, openSync, readFileSync, writeFileSync, realpathSync } from 'node:fs'
import path from 'node:path'
import { fileURLToPath } from 'node:url'
import net from 'node:net'
import { sha256, sourceIdentity } from '../src/migration-pilot/retained'

const [sourceArg, outputArg, mode, proposalId = 'baseline'] = process.argv.slice(2)
assert.ok(sourceArg && outputArg && ['baseline', 'transformed'].includes(mode), 'source output baseline|transformed [proposal-id]')
const source = realpathSync(sourceArg), output = path.resolve(outputArg)
mkdirSync(output, { recursive: true, mode: 0o700 })
const input = { source: sourceIdentity(source), mode, proposalId, expectation: mode === 'baseline' ? 'save-works-restart-loses-note' : 'save-and-restart-retain-note' }
const probe = net.createServer(); probe.listen(18820, '127.0.0.1'); await once(probe, 'listening'); await new Promise<void>(resolve => probe.close(() => resolve()))
const log = openSync(path.join(output, 'app.log'), 'a', 0o600)
execFileSync('dotnet', ['build', 'MigrationNotebook.csproj', '-warnaserror', '--nologo'], { cwd: source, timeout: 120000, stdio: ['ignore', log, log] })
const policy = '(version 1)(allow default)(deny network*)(allow network-inbound (local ip "localhost:*"))(allow network-outbound (remote ip "localhost:*"))(allow network-bind (local ip "localhost:*"))'
const cli = path.join(process.env.HOME!, '.codex/skills/playwright/scripts/playwright_cli.sh')
const session = 'migration-proof-' + process.pid
const browserLog = openSync(path.join(output, 'browser.log'), 'a', 0o600)
const browser = (...args: string[]) => execFileSync(cli, ['-s=' + session, ...args], { env: { ...process.env, npm_config_offline: 'true' }, timeout: 30000, stdio: ['ignore', browserLog, browserLog] })
let child: ReturnType<typeof spawn> | undefined
async function start() {
  assert.equal(process.platform, 'darwin', 'Use the qualified loopback sandbox on macOS')
  child = spawn('/usr/bin/sandbox-exec', ['-p', policy, 'dotnet', path.join(source, 'bin/Debug/net10.0/MigrationNotebook.dll')], { cwd: source, env: { PATH: process.env.PATH, HOME: process.env.HOME, DOTNET_CLI_TELEMETRY_OPTOUT: '1', NOTEBOOK_DATA_DIR: path.join(output, 'data') }, stdio: ['ignore', log, log] })
  for (let i = 0; i < 100; i++) {
    if (child.exitCode !== null || child.signalCode !== null) throw Error('FIXTURE_EXITED')
    try { const response = await fetch('http://127.0.0.1:18820/api/note'); if (response.ok) return } catch { /* readiness */ }
    await new Promise(resolve => setTimeout(resolve, 100))
  }
  throw Error('FIXTURE_READINESS_TIMEOUT')
}
async function stop() {
  if (!child || child.exitCode !== null || child.signalCode !== null) return
  const exited = once(child, 'exit'); child.kill('SIGTERM')
  const timer = setTimeout(() => child?.kill('SIGKILL'), 5000)
  try { await exited } finally { clearTimeout(timer); child = undefined }
}
const read = async () => { const r = await fetch('http://127.0.0.1:18820/api/note'); assert.equal(r.status, 200); return r.json() }
const value = 'Public migration proof: browser edit survived.'
try {
  await start()
  browser('open', 'http://127.0.0.1:18820')
  browser('snapshot')
  browser('run-code', `async page => {
    await page.getByRole('status').filter({hasText:'Loaded'}).waitFor();
    await page.getByRole('textbox', {name:'Note'}).fill(${JSON.stringify(value)});
    await page.getByRole('button', {name:'Save', exact:true}).click();
    await page.getByRole('status').filter({hasText:'Saved'}).waitFor();
  }`)
  assert.equal((await read()).text, value)
  const invalid = await fetch('http://127.0.0.1:18820/api/note', { method: 'PUT', headers: { 'content-type': 'application/json' }, body: JSON.stringify({ text: '' }) })
  assert.equal(invalid.status, 400); assert.equal((await read()).text, value)
  await stop(); await start()
  const expected = mode === 'baseline' ? 'Public fixture: edit this note.' : value
  assert.equal((await read()).text, expected)
  browser('reload')
  browser('run-code', `async page => {
    await page.getByRole('status').filter({hasText:'Loaded'}).waitFor();
    const value = await page.getByRole('textbox', {name:'Note'}).inputValue();
    if (value !== ${JSON.stringify(expected)}) throw Error('BROWSER_RESTART_VALUE_MISMATCH');
  }`)
  browser('snapshot')
  const observations = { frontend: { state: 'passed', reason: 'real-browser-read-edit-save-and-post-restart-read' }, backend: { state: 'passed', reason: 'GET-and-PUT-observed-invalid-input-refused-without-mutation' }, restart: { state: 'passed', reason: input.expectation }, humanAcceptance: 'not-observed; automated-synthetic-proof', scannerGap: 'unchanged' }
  const receipt = { schema: 'migration-pilot.runtime-proof.v1', generatorSha256: sha256(readFileSync(fileURLToPath(import.meta.url))), boundedInputSha256: sha256(JSON.stringify(input)), input, observations }
  writeFileSync(path.join(output, 'receipt.json'), JSON.stringify(receipt, null, 2) + '\n', { flag: 'wx', mode: 0o600 })
  console.log(JSON.stringify(observations, null, 2))
} finally { try { browser('close') } finally { await stop() } }
