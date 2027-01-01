/** Summarize only destination metadata; never hash browser transcripts or credentials. */
import { readFileSync, readdirSync } from 'node:fs';
import { createHash } from 'node:crypto';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
const root = process.argv[2];
if (!root) throw Error('usage: node scripts/network-audit/summarize.mjs audit-directory');
const hash = value => createHash('sha256').update(value).digest('hex');
function read(file) {
  const value = readFileSync(file, 'utf8');
  if (Buffer.byteLength(value) > 10_000_000) throw Error('audit input exceeds 10 MB bound');
  return value;
}
function browser(name) {
  const text = read(path.join(root, name)).split('### Result\n')[1];
  if (!text) throw Error('missing browser export');
  return JSON.parse(text.split('\n### ')[0].trim()).events;
}
const project = event => ({ phase:event.phase, api:event.api ?? event.kind, host:event.host ?? null, port:event.port ?? null, allowed:event.allowed ?? null });
const input = {
  before: browser('browser-before-fix.txt').map(project),
  after: browser('browser-after-fix.txt').map(project),
  backend: readdirSync(path.join(root, 'backend')).filter(n=>/^\d+\.ndjson$/.test(n)).sort().flatMap(n=>read(path.join(root,'backend',n)).trim().split('\n').map(s=>project(JSON.parse(s)))),
};
function count(events) {
  const app=events.filter(e=>e.phase==='application'&&e.host!==null);
  return { attempts:app.length, denied:app.filter(e=>e.allowed===false).length,
    destinations:[...new Set(app.map(e=>`${e.host}:${e.port??''}`))].sort(),
    deniedCanaries:events.filter(e=>e.phase==='observer-canary'&&e.allowed===false).length };
}
console.log(JSON.stringify({ schema:'private-local-network-audit.v1',
  generatorSha256:hash(read(fileURLToPath(import.meta.url))),
  boundedProjectedInputSha256:hash(JSON.stringify(input)),
  before:count(input.before), after:count(input.after), backend:count(input.backend),
  scope:'Browser-context HTTP/WebSocket and preloaded runtime APIs only; not an exhaustive OS process trace.'
},null,2));
