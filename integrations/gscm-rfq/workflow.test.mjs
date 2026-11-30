import assert from 'node:assert/strict';
import { readAccess } from './access.mjs';
import { test } from 'node:test';
import { mkdtemp, readFile, rm, stat, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { createServer } from 'node:http';
import { once } from 'node:events';
import { configureWorkflow, sendInquiry, WorkflowMonitor } from './workflow.mjs';

const customer = '演练客户';
const row = (number, round = '第1轮') => ({inquiryNumber:number, customer, round});
const full = rows => ({status:'OK', source:'portal-api', coverage:'all', rows});
function detail(row) {
  return {status:'OK', source:'portal-detail-api', inquiry:{...row, round:row.round.match(/\d+/u)[0], currency:'CNY'},
    materials:[{line:'0001', code:'003', name:'配件', quantity:'2.50', unit:'个', brand:'演练', spec:'x', privateValue:'HIDDEN'}],
    attachments:[{url:'HIDDEN'}]};
}
async function setup(t) {
  const path = await mkdtemp(join(tmpdir(), 'rfq-flow-'));
  t.after(() => rm(path, {recursive:true, force:true}));
  const accessPath = join(path, 'access.json');
  const grant = sales => writeFile(accessPath, JSON.stringify({sales}));
  await grant({'101':{customers:[customer]}, '102':{inquiryNumbers:['EXACT']}});
  const rows = [row('EXISTING')];
  const portal = {profile:path, listInquiries:async () => full(rows), workflowDetail:async r => detail(r)};
  const sent = [];
  const config = {portal, endpoint:'https://mate.example/api/v1/rfq/ingest', statePath:join(path,'workflow.json'),
    accessPath, loadAccess:() => readAccess(accessPath), deliver:async data => sent.push(data), log:() => {}};
  return {path, grant, rows, portal, sent, config};
}

test('the first complete list sets a silent baseline; an assigned new round is delivered once', async t => {
  const {rows, portal, sent, config} = await setup(t);
  const monitor = new WorkflowMonitor(config);
  portal.listInquiries = async () => ({...full(rows), coverage:'partial'});
  assert.equal((await monitor.tick()).status, 'WAITING_FOR_BASELINE');
  await assert.rejects(readFile(config.statePath), {code:'ENOENT'});
  portal.listInquiries = async () => full(rows);
  assert.equal((await monitor.tick()).status,'BASELINED');
  rows[0] = row('EXISTING','第2轮');
  rows.push(row('EXACT'), {...row('OUTSIDE'),customer:'未分配客户'});
  await Promise.all([monitor.tick(), monitor.tick()]);
  assert.deepEqual(sent.map(s => [s.inquiryNumber,s.salesUserId,s.round]),
    [['EXISTING','101','2'], ['EXACT','102','1']]);
  assert.equal(sent[0].lines[0].quantity,'2.50');
  assert.equal(JSON.stringify(sent).includes('HIDDEN'),false);
  await new WorkflowMonitor(config).tick();
  assert.equal(sent.length,2);
  assert.equal((await stat(config.statePath)).mode & 0o077,0);
});

test('acknowledgement loss, restart, portal outage and a reassignment preserve the original verified detail', async t => {
  const {rows, portal, sent, config, grant} = await setup(t);
  const initial = new WorkflowMonitor({...config, deliver:async () => {throw Error('network');}});
  await initial.tick();
  rows.push(row('NEW'));
  assert.equal((await initial.tick()).pending,1);
  const pending = JSON.parse(await readFile(config.statePath,'utf8')).pending;
  assert.equal(pending[0].payload.lines[0].code,'003');
  portal.listInquiries = async () => ({status:'LOGIN_REQUIRED'});
  portal.workflowDetail = async () => {throw Error('unexpected second read');};
  await grant({});
  const resumed = new WorkflowMonitor(config);
  await resumed.tick();
  assert.equal(sent.length,0);
  await grant({'103':{customers:[customer]}});
  assert.equal((await resumed.tick()).pending,0);
  assert.equal(sent[0].salesUserId,'103');
  assert.equal(sent[0].inquiryNumber,'NEW');
});

test('does not deliver a mismatched detail, malformed checkpoint, or a record revoked while reading', async t => {
  const {rows, portal, sent, config, grant} = await setup(t);
  const monitor = new WorkflowMonitor(config);
  await monitor.tick();
  rows.push(row('NEW'));
  portal.workflowDetail = async r => detail({...r,customer:'其他公司'});
  assert.equal((await monitor.tick()).errors,1);
  portal.workflowDetail = async r => {await grant({}); return detail(r);};
  assert.equal((await monitor.tick()).pending,1);
  assert.equal(sent.length,0);
  await writeFile(config.statePath, '{');
  await assert.rejects(monitor.tick(), /检查点/u);
  assert.equal(await readFile(config.statePath,'utf8'),'{');
});

test('ingest validates destination, refuses redirects and requires a positive business-level receipt', async t => {
  let responseMode = 'ok';
  let other = 0;
  const server = createServer(async (req,res) => {
    if (req.url !== '/api/v1/rfq/ingest') { other++; res.writeHead(500).end(); return; }
    assert.equal(req.headers['x-rfq-adapter-key'],'a'.repeat(32));
    if(responseMode === 'redirect') {res.writeHead(307,{Location:'/other'}).end();return;}
    res.writeHead(200,{'Content-Type':'application/json'});
    res.end(JSON.stringify(responseMode === 'ok' ? {code:200,data:{matched:false}} : {code:403}));
  }).listen(0,'127.0.0.1');
  await once(server,'listening');
  t.after(() => new Promise(resolve => {server.close(resolve);server.closeAllConnections();}));
  const {path, config} = await setup(t);
  const base = 'http://127.0.0.1:' + server.address().port;
  const env = {GSCM_WORKFLOW_BASE_URL:base,GSCM_WORKFLOW_INGEST_KEY:'a'.repeat(32),GSCM_ACCESS_FILE:config.accessPath};
  const monitor = configureWorkflow({profile:path},env);
  assert.deepEqual(await sendInquiry(monitor.endpoint,env.GSCM_WORKFLOW_INGEST_KEY,{}), {matched:false});
  responseMode = 'redirect';
  await assert.rejects(monitor.deliver({}));
  assert.equal(other,0);
  responseMode='invalid';
  await assert.rejects(monitor.deliver({}));
  assert.throws(() => configureWorkflow({profile:path},{...env,GSCM_WORKFLOW_BASE_URL:'http://example.org'}), /HTTPS/);
  assert.throws(() => configureWorkflow({profile:path},{...env,GSCM_WORKFLOW_INGEST_KEY:'abc'}), /32/);
  assert.equal(configureWorkflow({},{}),null);
});

test('standalone monitor uses live server assignments and never falls back to a local grant file', async t => {
  const {path,rows,portal} = await setup(t);
  let rules = [];
  const requests = [];
  let unavailable = false;
  const server = createServer(async (req,res) => {
    assert.equal(req.headers['x-rfq-adapter-key'],'k'.repeat(32));
    res.setHeader('Content-Type','application/json');
    if (req.url === '/api/v1/rfq/adapter/routes') {
      if (unavailable) { res.writeHead(503).end(); return; }
      res.end(JSON.stringify({code:200,data:{version:1,rules}})); return;
    }
    assert.equal(req.url,'/api/v1/rfq/ingest');
    let data = '';
    for await (const chunk of req) data += chunk;
    requests.push(JSON.parse(data));
    res.end(JSON.stringify({code:200,data:{matched:true,id:'abc'}}));
  }).listen(0,'127.0.0.1');
  await once(server,'listening');
  t.after(() => new Promise(resolve => {server.close(resolve);server.closeAllConnections();}));
  const monitor = configureWorkflow(portal,{
    GSCM_WORKFLOW_BASE_URL:'http://127.0.0.1:'+server.address().port,
    GSCM_WORKFLOW_INGEST_KEY:'k'.repeat(32),
    GSCM_ACCESS_FILE:join(path,'access.json'),
  });
  assert.equal((await monitor.tick()).status,'BASELINED');
  rows.push(row('NEW'));
  await monitor.tick();
  assert.equal(requests.length,0);
  rules=[{kind:'CUSTOMER',value:customer,salesUserId:'31',buyerUserId:null}];
  unavailable=true;
  await assert.rejects(monitor.tick(),/归属/u);
  assert.equal(requests.length,0);
  unavailable=false;
  await monitor.tick();
  assert.deepEqual(requests.map(req => [req.inquiryNumber,req.salesUserId]),[['NEW','31']]);
});
