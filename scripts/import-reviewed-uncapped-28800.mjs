// Fixed historical simulated journal import. No brokerage or credentials in output.
import fs from 'node:fs';
import path from 'node:path';
import os from 'node:os';
import {createHash} from 'node:crypto';
import {execFileSync} from 'node:child_process';
import {MongoClient,BSON} from 'mongodb';
import Papa from 'papaparse';
import {useImportTrades} from '../src/utils/addTrades.js';
import {currentUser,gotExistingTradesArray,existingTradesArray,uploadMfePrices,timeZoneTrade,executions,trades,blotter,pAndL} from '../src/stores/globals.js';
const SOURCE_SHA='ff5a6eba3341753876d7b1d0647dfaa9666a5e9de1a26d04357782a9f4be5306';
const APPROVAL_SHA='0d1cc0ce817b3dce9ab95e11ea2395704cd3e1e8e80ab96d58f3313e5c711e2e';
const RUN='apm-uncapped-28800-470240d223bf2670948c52bce12cec57fc67f54cb74b01a1d554fd76f4373d00';
const LEDGER_DIGEST='c39f166fc43dfbe0b8b67df9b5bfe7f92e24dde95fe0c7ff8f9a7c19c6808e81';
const ACCOUNT='SIMULATED GROSS #28800',OLD='SIMULATED GROSS #28582';
const EXPECTED={days:251,campaigns:26003,executions:52097,gross:42562.52};
const [root,backupDir,mode='verify']=process.argv.slice(2);
const support=path.join(os.homedir(),'Library/Application Support/TradeNote'), databaseDir=path.join(support,'db'),maintenance=path.join(support,'journal-import-maintenance.lock');
const reserve=16*1024**3;
if(!root||!backupDir||!['verify','replace'].includes(mode))throw Error('Usage: approved-root backup-dir verify|replace');
const sha=b=>createHash('sha256').update(b).digest('hex');
function exact(p,h){if(fs.realpathSync(p)!==p||fs.lstatSync(p).isSymbolicLink())throw Error('Unsafe source path');const b=fs.readFileSync(p);if(sha(b)!==h)throw Error('Pinned source hash mismatch');return JSON.parse(b)}
const ledger=exact(path.join(root,'expanded-candidates/28800.json'),SOURCE_SHA);
const approval=exact(path.join(root,'approved-runs/28800.json'),APPROVAL_SHA);
if(approval.runId!==RUN||approval.independentlyVerified!==true||approval.sha256!==SOURCE_SHA||approval.ledgerDigest!==LEDGER_DIGEST||
   ledger.id!==RUN||ledger.number!==28800||ledger.ledgerDigest!==LEDGER_DIGEST||ledger.promoted!==false||
   ledger.capacity.sharedCapital!=='unlimited'||ledger.capacity.concurrentPositions!=='unlimited'||ledger.evaluationScope!=='expanded-251')throw Error('Not independently approved exact uncapped #28800');
const cents=x=>Math.round(x*100),epoch=x=>Date.parse(x)/1000;
const rows=[],want=new Map(),expectedFlat=[];let expectedGross=0;
for(const [idx,day] of ledger.sessions.entries()){
 if(!/^\d{4}-\d\d-\d\d$/.test(day.date)||idx&&ledger.sessions[idx-1].date>=day.date)throw Error('Duplicate or invalid date');
 const activeEnd=new Map();
 for(const t of [...day.trades].sort((a,b)=>epoch(a.entryTime)-epoch(b.entryTime)||a.symbol.localeCompare(b.symbol))){
  if(t.status!=='closed'||!Array.isArray(t.events)||!t.events.length||t.entryTime!==t.events[0].time||t.exitTime!==t.events.at(-1).time||
    !t.events.every(e=>e.time.startsWith(day.date)&&Number.isInteger(epoch(e.time))))throw Error('Invalid campaign');
  const key=t.symbol+'|'+epoch(t.entryTime);if(want.has(key)||epoch(t.entryTime)<(activeEnd.get(t.symbol)||0))throw Error('Campaign overlap');
  activeEnd.set(t.symbol,epoch(t.exitTime));let shares=0,bought=0,gross=0,prev=0;
  const events=[];
  for(const [i,e] of t.events.entries()){
   if(!['buy','add','exit','partial','stop'].includes(e.kind)||!Number.isFinite(e.price)||e.price<=0||!Number.isInteger(e.qty)||e.qty<=0||epoch(e.time)<prev)throw Error('Invalid execution');
   prev=epoch(e.time);const buy=['buy','add'].includes(e.kind),date=day.date.slice(5,7)+'/'+day.date.slice(8,10)+'/'+day.date.slice(0,4),proceeds=e.qty*e.price*(buy?-1:1);
   shares+=buy?e.qty:-e.qty;bought+=buy?e.qty:0;gross+=proceeds;if(shares<0||(!shares&&i<t.events.length-1))throw Error('Unexpected position history');
   events.push([t.symbol,buy?'B':'S',e.qty,e.price,epoch(e.time)]);
   rows.push({Account:ACCOUNT,'T/D':date,'S/D':date,Currency:'USD',Type:'stock',Side:buy?'B':'S',Symbol:t.symbol,Qty:e.qty,Price:e.price,'Exec Time':e.time.slice(11,19),Comm:0,SEC:0,TAF:0,NSCC:0,Nasdaq:0,'ECN Remove':0,'ECN Add':0,'Gross Proceeds':proceeds,'Net Proceeds':proceeds,'Clr Broker':'SIM',Liq:'',Note:'Historical ideal-gross simulation '+RUN});
  }
  if(shares||bought!==t.qty||Math.abs(gross-t.gross)>1e-6)throw Error('Campaign conservation mismatch');
  want.set(key,{trade:t,events});expectedFlat.push(...events);expectedGross+=gross;
 }
}
if(ledger.sessions.length!==EXPECTED.days||want.size!==EXPECTED.campaigns||rows.length!==EXPECTED.executions||cents(expectedGross)!==cents(EXPECTED.gross))throw Error('Exact ledger totals mismatch');
function event(e){return [e.symbol,e.side,e.quantity,e.price,e.execTime]}
const sig=e=>JSON.stringify(e);
function verifyDocs(docs){
 const actual=docs.flatMap(d=>d.trades),flat=docs.flatMap(d=>d.executions),seen=new Set();
 const execById=new Map(flat.map(e=>[e.id,e]));if(execById.size!==flat.length)throw Error('Duplicate native execution identity');
 if(docs.length!==EXPECTED.days||actual.length!==EXPECTED.campaigns||flat.length!==EXPECTED.executions||cents(actual.reduce((s,t)=>s+t.grossProceeds,0))!==cents(EXPECTED.gross))throw Error('Stored totals mismatch');
 for(const t of actual){
  const key=t.symbol+'|'+t.entryTime,ref=want.get(key);
  if(!ref||seen.has(key)||t.account!==ACCOUNT||t.openPosition||t.grossProceeds!==t.netProceeds||
    t.buyQuantity!==ref.trade.qty||t.sellQuantity!==ref.trade.qty||t.exitTime!==epoch(ref.trade.exitTime)||
    t.entryPrice!==ref.trade.entryPrice||t.exitPrice!==ref.trade.exitPrice||Math.abs(t.grossProceeds-ref.trade.gross)>1e-6||
    t.executionsCount!==ref.events.length||t.executions.some(id=>!execById.has(id)||execById.get(id).trade!==t.id)||
    JSON.stringify(t.executions.map(id=>event(execById.get(id))))!==JSON.stringify(ref.events))throw Error('Native campaign event reconciliation mismatch '+key);

  seen.add(key);
 }
 if(JSON.stringify(flat.map(event).map(sig).sort())!==JSON.stringify(expectedFlat.map(sig).sort()))throw Error('Native flat execution reconciliation mismatch');
 return {days:docs.length,campaigns:actual.length,executions:flat.length,gross:EXPECTED.gross};
}
function verifyQuiescent(){
 if(process.env.TRADENOTE_DATABASE!=='tradenote')throw Error('Exact logical journal database required');
 const uri=new URL(process.env.MONGO_URI);
 if(uri.hostname!=='127.0.0.1'||uri.port!=='27028')throw Error('Expected isolated loopback journal database');
 let appLoaded=false;
 try{execFileSync('/bin/launchctl',['print','gui/'+process.getuid()+'/com.local.tradenote.app'],{stdio:'ignore'});appLoaded=true}catch(e){if(e.status!==113&&e.status!==1)throw e}
 if(appLoaded)throw Error('Stop TradeNote app launch agent before replacement');
 const ps=execFileSync('/bin/ps',['-axo','pid=,command='],{encoding:'utf8'});
 if(ps.split('\n').some(line=>/\bnode(?:20)?\b/.test(line)&&/(?:TradeNote\/index\.mjs|TradeNote\/index\.mjs|--env-file=.*TradeNote\/app\.env.*index\.mjs)/.test(line)&&!line.includes('import-reviewed-uncapped')))throw Error('TradeNote app writer still running');
 const clients=execFileSync('/usr/sbin/lsof',['-nP','-iTCP:27028','-sTCP:ESTABLISHED','-Fpc'],{encoding:'utf8'});
 let pid=null,ours=false,mongo=false;
 for(const line of clients.split('\n')){
  if(line.startsWith('p'))pid=Number(line.slice(1));
  if(line.startsWith('c')){
   if(pid===process.pid)ours=true;
   else if(line==='cmongod')mongo=true;
   else throw Error('Other database client exists; no swap');
  }
 }
 if(!ours||!mongo)throw Error('Cannot establish exclusive local journal writer');
}
function privateDirectory(p,expected){
 if(p!==expected||fs.realpathSync(p)!==p)throw Error('Unexpected local journal directory');
 const st=fs.lstatSync(p);if(!st.isDirectory()||st.isSymbolicLink()||st.uid!==process.getuid()||st.mode&0o077)throw Error('Untrusted local journal directory');
 return st;
}
function checkSpace(additional=0){
 const b=privateDirectory(backupDir,path.join(support,'backups')),db=privateDirectory(databaseDir,path.join(support,'db'));
 if(b.dev!==db.dev)throw Error('Journal database and backup must retain exact local volume');
 for(const p of [backupDir,databaseDir]){const st=fs.statfsSync(p);if(st.bavail*st.bsize<reserve+additional)throw Error('SSD reserve cannot accommodate journal backup and stage')}
}
function fsyncDir(dir){const fd=fs.openSync(dir,'r');try{fs.fsyncSync(fd)}finally{fs.closeSync(fd)}}
function writePrivate(file,data){const fd=fs.openSync(file,'wx',0o600);try{fs.writeFileSync(fd,data);fs.fsyncSync(fd)}finally{fs.closeSync(fd)}fsyncDir(path.dirname(file))}
const equalAccounts=(a,b)=>BSON.EJSON.stringify(a,{relaxed:false})===BSON.EJSON.stringify(b,{relaxed:false});
if(process.env.TRADENOTE_DATABASE!=='tradenote'||new URL(process.env.MONGO_URI).hostname!=='127.0.0.1'||new URL(process.env.MONGO_URI).port!=='27028')throw Error('Pinned local database only');
let lock=false,swapStarted=false,swapDone=false,client;
try{
 if(mode==='replace'){checkSpace();writePrivate(maintenance,JSON.stringify({pid:process.pid,runId:RUN,startedAt:new Date().toISOString()}));lock=true;}
 client=await MongoClient.connect(process.env.MONGO_URI);const db=client.db('tradenote');
 const users=await db.collection('_User').find({}, {projection:{accounts:1,timeZone:1}}).toArray();
 if(users.length!==1||users[0].accounts?.length!==1||users[0].accounts[0].value!==OLD)throw Error('Only existing #28582 simulated journal may be replaced');
 const user=users[0];currentUser.value={objectId:user._id,timeZone:user.timeZone};timeZoneTrade.value='America/New_York';gotExistingTradesArray.value=true;existingTradesArray.length=0;uploadMfePrices.value=false;
 const fakeParse={Object:{extend:()=>class{}},Query:class{equalTo(){}descending(){}async find(){return []}}};
 const originalLog=console.log;console.log=()=>{};
 try{await useImportTrades(Papa.unparse(rows),'api','template',fakeParse)}finally{console.log=originalLog}
 const now=new Date(),docs=Object.keys(trades).sort().map(k=>({_id:sha(RUN+':'+k).slice(0,10),_p_user:'_User$'+user._id,date:new Date(new Date(Number(k)*1000).toISOString().slice(0,10)),dateUnix:Number(k),openPositions:false,executions:executions[k],trades:trades[k],blotter:blotter[k],pAndL:pAndL[k],_rperm:[user._id],_wperm:[user._id],_acl:{[user._id]:{r:true,w:true}},_created_at:now,_updated_at:now}));
 console.log('VALIDATED',JSON.stringify(verifyDocs(docs)));
 if(mode==='replace'){
  verifyQuiescent();
  const marker=path.join(path.dirname(backupDir),'verified-28800-import.json');
  if(fs.existsSync(marker))throw Error('Import marker already exists');
  const prior=await db.collection('trades').find().toArray();
  if(prior.length!==251||prior.flatMap(d=>d.trades).length!==10053||prior.flatMap(d=>d.executions).length!==20106||
    prior.some(d=>d._p_user!=='_User$'+user._id||d.trades.some(t=>t.account!==OLD||t.openPosition)||d.executions.some(t=>t.account!==OLD)))throw Error('Unexpected prior account or trade inventory');
  const encoded=BSON.EJSON.stringify({trades:prior,accounts:user.accounts,userId:user._id},{relaxed:false});
  checkSpace(Buffer.byteLength(encoded)+100*1024**2);
  const stamp=Date.now(),backup=path.join(backupDir,'journal-before-28800-'+stamp+'.ejson');
  writePrivate(backup,encoded);
  if(BSON.EJSON.stringify(BSON.EJSON.parse(fs.readFileSync(backup,'utf8')),{relaxed:false})!==encoded||sha(fs.readFileSync(backup))!==sha(encoded))throw Error('Backup exact verification failed');
  const stage='trades_stage_28800_'+stamp,old='trades_old_28582_'+stamp;
  const journal=path.join(backupDir,'swap-28800-'+stamp+'.json');
  writePrivate(journal,JSON.stringify({schema:'simulated-journal-swap-v1',backup,backupSHA256:sha(encoded),stage,old,originalAccount:OLD,newAccount:ACCOUNT,priorAccountSHA256:sha(BSON.EJSON.stringify(user.accounts,{relaxed:false})),userId:user._id,recovery:'Inspect collection names and current simulated account with app stopped. Retain old collection and backup. Never drop or overwrite a collection until its exact identity is verified.'}));
  await db.collection(stage).insertMany(docs);
  for(const i of await db.collection('trades').indexes()){if(i.name==='_id_')continue;const {key,v,ns,...options}=i;await db.collection(stage).createIndex(key,options)}
  verifyDocs(await db.collection(stage).find().toArray());
  // Last-moment exact comparison, no changes to application account or other collections.
  verifyQuiescent();checkSpace();
  const current=await db.collection('trades').find().toArray();
  const fresh=await db.collection('_User').findOne({_id:user._id},{projection:{accounts:1}});
  if(!fresh||BSON.EJSON.stringify({trades:current,accounts:fresh.accounts,userId:user._id},{relaxed:false})!==encoded)throw Error('Prior simulated journal or account changed during staging');
  swapStarted=true;await db.collection('trades').rename(old);
  const newAccounts=[{value:ACCOUNT,label:ACCOUNT}];
  try{
   await db.collection(stage).rename('trades');
   const updated=await db.collection('_User').updateOne({_id:user._id,accounts:fresh.accounts},{$set:{accounts:newAccounts}});
   if(updated.matchedCount!==1)throw Error('Simulated account changed');
   const currentOwner=await db.collection('_User').findOne({_id:user._id},{projection:{accounts:1}});
   if(!currentOwner||!equalAccounts(currentOwner.accounts,newAccounts))throw Error('Account readback differs');
   verifyDocs(await db.collection('trades').find().toArray());verifyQuiescent();
   const receipt=JSON.stringify({schema:'verified-simulated-journal-v1',runId:RUN,sourceSHA256:SOURCE_SHA,approvalSHA256:APPROVAL_SHA,ledgerDigest:LEDGER_DIGEST,independentlyVerifiedSource:true,importVerified:true,...EXPECTED});
   const markerTmp=marker+'.'+stamp+'.tmp';writePrivate(markerTmp,receipt);try{fs.linkSync(markerTmp,marker);fsyncDir(path.dirname(marker))}finally{fs.unlinkSync(markerTmp);fsyncDir(path.dirname(markerTmp))}
   swapDone=true;
  }catch(e){
   // Never overwrite an account changed by another process. If quiescence
   // or exact stage identity cannot be re-established, hold with old+backup.
   verifyQuiescent();
   if(fs.existsSync(marker))throw Error('Rollback held: import marker present after uncertain commit; use durable journal');
   const observed=await db.collection('_User').findOne({_id:user._id},{projection:{accounts:1}});
   if(!observed)throw Error('Rollback held: owner missing');
   if(equalAccounts(observed.accounts,newAccounts)){
    const undone=await db.collection('_User').updateOne({_id:user._id,accounts:newAccounts},{$set:{accounts:fresh.accounts}});
    if(undone.matchedCount!==1)throw Error('Rollback held: simulated account changed; use durable swap journal');
   }else if(!equalAccounts(observed.accounts,fresh.accounts))throw Error('Rollback held: unexpected account; use durable swap journal');
   const restored=await db.collection('_User').findOne({_id:user._id},{projection:{accounts:1}});
   if(!restored||!equalAccounts(restored.accounts,fresh.accounts))throw Error('Rollback held: account readback differs');
   if((await db.listCollections({name:'trades'}).toArray()).length){verifyDocs(await db.collection('trades').find().toArray());await db.collection('trades').rename(stage)}
   await db.collection(old).rename('trades');
   const restoredTrades=await db.collection('trades').find().toArray();
   if(BSON.EJSON.stringify({trades:restoredTrades,accounts:restored.accounts,userId:user._id},{relaxed:false})!==encoded)throw Error('Rollback held: restored trade bytes differ');
   swapDone=true;
   throw e;
  }
  // Keep old collection as reversible rollback, not attached to current journal.
  console.log('REPLACED',JSON.stringify({backup,backupSHA256:sha(encoded),rollbackCollection:old,swapJournal:journal,...EXPECTED}));
 }
}finally{if(client)await client.close();if(lock&&(!swapStarted||swapDone)){fs.unlinkSync(maintenance);fsyncDir(path.dirname(maintenance))}}
