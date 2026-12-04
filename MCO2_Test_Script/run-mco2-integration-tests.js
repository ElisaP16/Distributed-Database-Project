#!/usr/bin/env node
'use strict';
/**
 * MCO2 integration test runner for the API in MCO2 WebApp/routes/api_routes.js.
 * Node.js 18+. Uses only built-in modules and fetch.
 * Run against a disposable deployment: creates/updates/deletes test payments and simulates outages.
 */
const fs=require('node:fs'), path=require('node:path');
const BASE=(process.env.MCO2_BASE_URL||'http://localhost:3000').replace(/\/$/,'');
const REPEATS=Math.max(3,Number(process.env.TEST_REPEATS||3));
const TIMEOUT=Number(process.env.TEST_TIMEOUT_MS||10000);
const WAIT=Number(process.env.REPLICATION_WAIT_MS||1500);
const CUTOFF=Number(process.env.MCO2_CUSTOMER_CUTOFF||485);
const C2=Number(process.env.MCO2_NODE2_CUSTOMER_ID||1);
const C3=Number(process.env.MCO2_NODE3_CUSTOMER_ID||486);
const STAFF=Number(process.env.MCO2_TEST_STAFF_ID||1);
const OUT=process.env.TEST_OUTPUT_DIR||path.join(process.cwd(),'mco2-test-results');
const results=[], pending={};
const sleep=ms=>new Promise(r=>setTimeout(r,ms));
const stamp=()=>{const d=new Date(),l=new Date(d-d.getTimezoneOffset()*60000);return l.toISOString().slice(0,19)};
const amt=n=>Number((12+(n%700)/100).toFixed(2));
async function req(method,url,body){
 const r=await fetch(BASE+url,{method,headers:{'content-type':'application/json'},body:body===undefined?undefined:JSON.stringify(body),signal:AbortSignal.timeout(TIMEOUT)});
 const t=await r.text();let data;try{data=t?JSON.parse(t):null}catch{data=t}return {status:r.status,ok:r.ok,data};
}
function check(v,m){if(!v)throw Error(m)}
function record(id,cat,name,run,ok,expected,actual,notes=''){results.push({testCase:id,category:cat,scenario:name,execution:run,expected,actual,result:ok?'PASS':'FAIL',notes,timestamp:new Date().toISOString()})}
async function scenario(id,cat,name,fn){for(let run=1;run<=REPEATS;run++){try{let x=await fn(run);record(id,cat,name,run,true,x.expected,x.actual,x.notes||'')}catch(e){record(id,cat,name,run,false,'Scenario assertion succeeds',e.message)}}}
async function status(){let r=await req('GET','/api/status');check(r.ok,`/api/status HTTP ${r.status}: ${JSON.stringify(r.data)}`);return r.data}
async function read(id){let r=await req('GET',`/api/payments?search=${encodeURIComponent(id)}&searchField=payment_id&limit=5`);check(r.ok,`GET payments HTTP ${r.status}`);return (r.data.data||[]).find(x=>Number(x.payment_id)===Number(id))||null}
async function create(customer,amount){let r=await req('POST','/api/payments',{customer_id:customer,amount,payment_date:stamp(),staff_id:STAFF});check(r.ok,`POST payments HTTP ${r.status}: ${JSON.stringify(r.data)}`);check(r.data?.record?.payment_id!=null,'Create response lacks record.payment_id');return r.data}
async function update(id,amount){let r=await req('PUT',`/api/payments/${id}`,{amount,staff_id:STAFF,payment_date:stamp()});check(r.ok,`PUT #${id} HTTP ${r.status}: ${JSON.stringify(r.data)}`);return r.data}
async function toggle(id,online){let r=await req('POST',`/api/nodes/${id}/toggle`,{online});check(r.ok&&r.data?.online===online,`Toggle Node ${id}=${online} failed: ${JSON.stringify(r.data)}`)}
async function recover(){let r=await req('POST','/api/nodes/recover');check(r.ok,`Recovery HTTP ${r.status}: ${JSON.stringify(r.data)}`);return r.data}
async function waitFor(fn,label){let end=Date.now()+20000,last;while(Date.now()<end){try{last=await fn();if(last)return last}catch(e){last=e.message}await sleep(300)}throw Error(`${label} timed out; last=${JSON.stringify(last)}`)}
async function cleanup(id){if(id==null)return;let r=await req('DELETE',`/api/payments/${id}`);if(![200,404].includes(r.status))throw Error(`Cleanup #${id}: HTTP ${r.status}`)}
async function restore(){for(let n of [1,2,3])try{await toggle(n,true)}catch{};try{await recover()}catch{}}
async function main(){
 console.log(`MCO2 integration tests ${BASE}; ${REPEATS} runs/scenario`);
 let initial=await status();check(initial.nodes,'API /api/status must return nodes[1..3]');
 check(C2>=1&&C2<=CUTOFF,'MCO2_NODE2_CUSTOMER_ID must be within 1..cutoff');
 check(C3>CUTOFF,'MCO2_NODE3_CUSTOMER_ID must be > cutoff');
 let s=await status();check(s.nodes[1].online&&s.nodes[2].online&&s.nodes[3].online,'Start with all DB nodes online');

 await scenario('TC-01','Concurrency','Concurrent readers access the same payment',async run=>{
  let c=await create(C2,amt(run)),id=c.record.payment_id;
  try{let rows=await Promise.all(Array.from({length:8},()=>read(id)));check(rows.every(Boolean),'One or more readers did not find row');let sig=JSON.stringify(rows[0]);check(rows.every(x=>JSON.stringify(x)===sig),'Concurrent reads returned different row values');return{expected:'8 concurrent reads return the same row value',actual:`8/8 reads matched payment ${id}`} }finally{await cleanup(id)}
 });
 await scenario('TC-02','Concurrency','One writer overlaps with concurrent readers',async run=>{
  let c=await create(C2,amt(run+10)),id=c.record.payment_id;
  try{let [w,rs]=await Promise.all([update(id,30+run),Promise.all(Array.from({length:8},async()=>{let x=await read(id);check(x&&Number(x.amount)>0,'Reader saw missing/invalid row');return x}))]);let final=await read(id);check(rs.length===8&&Number(final.amount)===Number((30+run).toFixed(2)),'Final writer value not visible');return{expected:'Writer commits; readers receive complete valid rows; final value is visible',actual:`8 readers valid; final amount=${final.amount}`,notes:'HTTP overlap only; direct SQL sessions are required to prove isolation anomalies.'}}finally{await cleanup(id)}
 });
 await scenario('TC-03','Concurrency','Concurrent writers target the same payment',async run=>{
  let c=await create(C2,amt(run+20)),id=c.record.payment_id,values=[41+run,51+run,61+run];
  try{let out=await Promise.allSettled(values.map(v=>update(id,v)));check(out.some(x=>x.status==='fulfilled'),'All writers failed');let f=await read(id);check(f&&values.some(v=>Number(f.amount)===v),'Final value is not one complete submitted value');return{expected:'At least one write succeeds; final row contains a complete submitted value',actual:`${out.filter(x=>x.status==='fulfilled').length}/3 writes succeeded; final=${f.amount}`,notes:'This is not proof of serializability or absence of lost updates.'}}finally{await cleanup(id)}
 });
 await scenario('TC-04','Concurrency','Concurrent update and delete conflict',async run=>{
  let c=await create(C2,amt(run+30)),id=c.record.payment_id;
  let out=await Promise.allSettled([update(id,71+run),req('DELETE',`/api/payments/${id}`)]),f=await read(id);
  check(out.some(x=>x.status==='fulfilled'),'Both operations failed');check(f===null||(Number(f.payment_id)===id&&Number(f.amount)>0),'Final state invalid');if(f)await cleanup(id);
  return{expected:'Conflict resolves to either an absent row or a complete valid row',actual:`update=${out[0].status}; delete=${out[1].status}; row=${f?'present':'absent'}`}
 });
 // Central-origin API writes routed into each customer partition. The current API has no branch-origin write selector.
 for(const [node,cust,tc] of [[2,C2,'TC-05'],[3,C3,'TC-06']]){
  await scenario(tc,'Replication',`Central API write for Node ${node} partition is visible`,async run=>{
   let c=await create(cust,amt(run+node+40)),id=c.record.payment_id;
   try{await sleep(WAIT);let row=await read(id),st=await status();check(row&&Number(row.customer_id)===cust,'Record not visible through logical read');check(st.consistent===true,'Cluster not consistent after write');return{expected:`Customer range for Node ${node} is represented in the logical data and status is consistent`,actual:`payment=${id}; customer=${cust}; consistent=${st.consistent}`,notes:'Central-origin routing only. It does not test a write originating at branch Node 2/3.'}}finally{await cleanup(id)}
  })
 }
 await scenario('TC-07','Replication','Update then delete are visible through logical read',async run=>{
  let c=await create(C3,amt(run+60)),id=c.record.payment_id;
  await update(id,81+run);await sleep(WAIT);let f=await read(id);check(f&&Number(f.amount)===81+run,'Updated value not visible');
  let d=await req('DELETE',`/api/payments/${id}`);check(d.ok,`Delete HTTP ${d.status}`);await sleep(WAIT);check(!(await read(id)),'Deleted row remains visible');
  return{expected:'Update is visible and delete removes row from logical view',actual:`payment=${id}; update and delete observed`}
 });
 // Step 4.1/4.2: shard accepts failover write while central is simulated down; then catch-up.
 await scenario('TC-08','Failure/Recovery','Node 2 accepts a write while central Node 1 is down',async run=>{
  await toggle(1,false);let c=await create(C2,amt(run+100));let id=c.record.payment_id;pending.primary=pending.primary||[];pending.primary.push(id);
  check(c.queuedFor===1,`Expected queuedFor=1, got ${c.queuedFor}`);
  return{expected:'Branch write commits and is queued for central Node 1',actual:`payment=${id}; executedOn=${c.executedOn}; queuedFor=${c.queuedFor}`}
 });
 await scenario('TC-09','Failure/Recovery','Central Node 1 recovers and catches up',async()=>{
  check(pending.primary?.length,'No failover writes captured');await toggle(1,true);await waitFor(async()=>{let s=await status();return s.nodes[1].online},'Node1 online');await recover();
  await waitFor(async()=>{let s=await status();return s.consistent&&Number(s.pendingTotal)===0},'central recovery consistency');
  for(let id of pending.primary)await cleanup(id);return{expected:'All queued branch writes replay; pending queue clears',actual:`${pending.primary.length} queued record(s); consistent=true`}
 });
 // Step 4.3/4.4 for both partition nodes.
 for(const [node,cust,tc1,tc2] of [[2,C2,'TC-10','TC-11'],[3,C3,'TC-12','TC-13']]){
  await scenario(tc1,'Failure/Recovery',`Central write queues while Node ${node} is down`,async run=>{
   await toggle(node,false);let c=await create(cust,amt(run+200+node));pending[node]=pending[node]||[];pending[node].push(c.record.payment_id);
   check(c.queuedFor===node,`Expected queuedFor=${node}; got ${c.queuedFor}`);
   return{expected:`Central write commits; replication to unavailable Node ${node} remains queued`,actual:`payment=${c.record.payment_id}; queuedFor=${c.queuedFor}`}
  });
  await scenario(tc2,'Failure/Recovery',`Node ${node} recovers and receives missed writes`,async()=>{
   check(pending[node]?.length,`No pending record captured for Node ${node}`);await toggle(node,true);
   await waitFor(async()=>{let s=await status();return s.nodes[node].online},`Node ${node} online`);await recover();
   await waitFor(async()=>{let s=await status();return s.consistent&&Number(s.pendingTotal)===0},`Node ${node} catch-up`);
   for(let id of pending[node])await cleanup(id);return{expected:`Node ${node} receives queued changes; pending queue clears`,actual:`${pending[node].length} queued record(s); consistent=true`}
  })
 }
 await restore();
 try{let f=await status();check(f.consistent&&Number(f.pendingTotal)===0&&[1,2,3].every(n=>f.nodes[n].online),'Final cluster is not fully online/consistent');record('TC-FINAL','Final state','All nodes restored and consistent',1,true,'All online; pending=0; consistent=true','All three online; pending=0; consistent=true')}catch(e){record('TC-FINAL','Final state','All nodes restored and consistent',1,false,'All online; pending=0; consistent=true',e.message)}
 fs.mkdirSync(OUT,{recursive:true});let ts=new Date().toISOString().replace(/[:.]/g,'-'),json=path.join(OUT,`mco2-results-${ts}.json`),csv=path.join(OUT,`mco2-results-${ts}.csv`);
 fs.writeFileSync(json,JSON.stringify({baseUrl:BASE,repeats:REPEATS,generatedAt:new Date().toISOString(),results},null,2));
 let keys=Object.keys(results[0]),q=x=>`"${String(x??'').replace(/"/g,'""')}"`;fs.writeFileSync(csv,[keys.join(','),...results.map(r=>keys.map(k=>q(r[k])).join(','))].join('\n'));
 let pass=results.filter(x=>x.result==='PASS').length,fail=results.length-pass;console.log(`\n${pass} PASS / ${fail} FAIL / ${results.length} executions\nJSON: ${json}\nCSV: ${csv}`);if(fail)process.exitCode=1;
}
main().catch(async e=>{console.error('Runner aborted:',e);await restore();process.exitCode=2});
