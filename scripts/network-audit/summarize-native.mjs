/** Public-safe summary: hash the projection, never private NetLog, paths or cookies. */
import { readFileSync } from 'node:fs';
import { createHash } from 'node:crypto';
import { fileURLToPath } from 'node:url';
import path from 'node:path';
const [dir, proofFile] = process.argv.slice(2);
if (!dir || !proofFile) throw Error('usage: summarize-native.mjs audit-directory proof-result');
const hash = data => createHash('sha256').update(data).digest('hex');
function read(file) { const b=readFileSync(file); if(b.length>20_000_000)throw Error('input budget exceeded'); return b.toString(); }
const input={};
for(const name of ['browser','servers','proof','calibration']) {
 const file=name==='calibration'?'calibration.ndjson':`${name}-native.ndjson`;
 input[name]=read(path.join(dir,file)).trim().split('\n').map(line=>{
  const e=JSON.parse(line);return {api:e.api,host:e.host,port:e.port,allowed:e.allowed};
 });
}
const page=JSON.parse(read(path.join(dir,'page-events.txt')).split('### Result\n')[1].split('\n### ')[0].trim());
input.page=page.events.map(({phase,kind,host,port,allowed})=>({phase,kind,host,port,allowed}));
input.serviceWorkers=page.serviceWorkers;
const proof=JSON.parse(read(proofFile));
input.recovery={passed:proof.passed,commits:proof.commits,sourceDiffSha256:proof.sourceDiffSha256,generatorSha256:proof.generatorSha256,inputSha256:proof.inputSha256};
const summary={};
for(const name of ['browser','servers','proof','calibration']) {
 const a=input[name];summary[name]={events:a.length,loadedProcesses:a.filter(e=>e.api==='native-ready').length,denied:a.filter(e=>!e.allowed).reduce((r,e)=>{const k=`${e.api} ${e.host}:${e.port}`;r[k]=(r[k]??0)+1;return r;},{})};
}
const application=input.page.filter(e=>e.phase==='application');
summary.page={attempts:application.length,externalAttempts:application.filter(e=>!e.allowed).length,serviceWorkers:input.serviceWorkers};
console.log(JSON.stringify({schema:'private-local-native-audit.v1',generatorSha256:hash(read(fileURLToPath(import.meta.url))),observerSha256:hash(read(new URL('native.c',import.meta.url))),boundedProjectedInputSha256:hash(JSON.stringify(input)),summary,recovery:input.recovery,limitations:['Browser IPv6 reachability probes and deliberate canaries are retained in denied counts.','Standard socket/DNS APIs in the tested process trees; not malicious direct syscalls or arbitrary future extensions.']},null,2));
