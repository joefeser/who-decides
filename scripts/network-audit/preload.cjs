// Test-only observer. Never loaded by normal startup. Stores destinations, not payloads.
const fs = require('node:fs');
const net = require('node:net');
const http = require('node:http');
const https = require('node:https');
const dns = require('node:dns');
const path = require('node:path');
const dir = process.env.POC_NETWORK_AUDIT_DIR;
if (!dir) throw Error('POC_NETWORK_AUDIT_DIR required');
fs.mkdirSync(dir, {recursive:true, mode:0o700});
const file = path.join(dir, `${process.pid}.ndjson`);
let phase = 'observer-canary';
function record(api, host, port) {
  host = String(host ?? 'localhost').toLowerCase().replace(/^\[|\]$/g, '');
  const allowed = ['localhost','127.0.0.1','::1'].includes(host);
  fs.appendFileSync(file, JSON.stringify({pid:process.pid, phase, api, host, port:port ?? null, allowed})+'\n', {mode:0o600});
  if (!allowed) { const e = Error('AUDIT_EXTERNAL_DESTINATION'); e.code='EPERM'; throw e; }
}
function url(api, value) {
  const u = new URL(typeof value === 'string' || value instanceof URL ? value : value.url);
  record(api,u.hostname,u.port || (u.protocol==='https:' || u.protocol==='wss:' ? 443:80));
}
const fetchOriginal=globalThis.fetch;
globalThis.fetch=function(input, init) { url('fetch',input); return fetchOriginal.call(this,input,init); };
const connectOriginal=net.Socket.prototype.connect;
net.Socket.prototype.connect=function(...args) {
  let a=args[0]; if(Array.isArray(a)) a=a[0];
  if (typeof a==='object' && a?.path) { record('net-unix','localhost',null); }
  else if(typeof a==='object') record('net',a?.host,a?.port);
  else if(typeof a==='number' || /^\d+$/.test(a)) record('net',typeof args[1]==='string'?args[1]:'localhost',a);
  else record('net-unix','localhost',null);
  return connectOriginal.apply(this,args);
};
for(const [name,mod] of [['http',http],['https',https]]) {
  for(const method of ['request','get']) {
    const original=mod[method]; mod[method]=function(...args) {
      const a=args[0];
      if(typeof a==='string'||a instanceof URL) url(`${name}.${method}`,a);
      else record(`${name}.${method}`,a?.hostname??a?.host,a?.port??(name==='https'?443:80));
      return original.apply(this,args);
    };
  }
}
for(const mod of [dns,dns.promises]) for(const name of ['lookup','resolve','resolve4','resolve6']) {
  const original=mod[name]; mod[name]=function(host,...args) { record(`dns.${name}`,host,null); return original.call(this,host,...args); };
}
if(globalThis.WebSocket) {
 const WS=globalThis.WebSocket;
 globalThis.WebSocket=class extends WS { constructor(address,...args) { url('websocket',address); super(address,...args); } };
}
if(globalThis.Bun?.connect) {
 const original=Bun.connect; Bun.connect=function(options) { record('bun.connect',options.hostname,options.port); return original.call(this,options); };
}
// Validate each installed observer before app imports. No canary reaches the network.
const probes=[()=>fetch('http://192.0.2.1:443/poc-audit-canary'),()=>net.connect({host:'192.0.2.1',port:443}),()=>http.get('http://192.0.2.1/poc-audit-canary'),()=>https.get('https://192.0.2.1/poc-audit-canary'),()=>dns.lookup('poc-audit.invalid')];
if(globalThis.WebSocket) probes.push(()=>new WebSocket('ws://192.0.2.1/poc-audit-canary'));
if(globalThis.Bun?.connect) probes.push(()=>Bun.connect({hostname:'192.0.2.1',port:443,socket:{data(){}}}));
for(const probe of probes) { let denied=false; try { probe(); } catch(e) { if(e.code==='EPERM') denied=true; else throw e; } if(!denied) throw Error('OBSERVER_CANARY_FAILED'); }
phase='application';
fs.appendFileSync(file,JSON.stringify({pid:process.pid,phase,api:'observer-ready',runtime:process.versions.bun?'bun':'node',canaries:probes.length})+'\n',{mode:0o600});
require('node:module').syncBuiltinESMExports();
