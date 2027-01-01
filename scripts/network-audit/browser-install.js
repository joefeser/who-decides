async (page) => {
  const context=page.context();
  context.pocAudit={phase:'observer-canary',events:[]};
  const audit=context.pocAudit;
  function observe(kind,value) {
    const u=new URL(value); const allowed=u.hostname==='127.0.0.1' && ['18798','13100'].includes(u.port);
    audit.events.push({phase:audit.phase,kind,host:u.hostname,port:u.port,allowed});
    return allowed;
  }
  await context.route('**/*', route => observe('request',route.request().url()) ? route.continue() : route.abort('blockedbyclient'));
  await context.routeWebSocket('**/*', ws => { if(observe('websocket',ws.url())) ws.connectToServer(); else ws.close(); });
  const canaryPage=await context.newPage();
  try { await canaryPage.goto('http://192.0.2.1/poc-audit-canary',{timeout:5000}); } catch {}
  await canaryPage.close();
  if(!audit.events.some(e=>e.phase==='observer-canary'&&!e.allowed)) throw Error('BROWSER_OBSERVER_CANARY_FAILED');
  audit.phase='application';
  await page.goto('http://127.0.0.1:13100');
  return {observerReady:true,canaryDetected:true};
}
