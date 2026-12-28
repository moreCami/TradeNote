import fs from 'node:fs';
import {createHash} from 'node:crypto';
import {MongoClient, BSON} from 'mongodb';
import Papa from 'papaparse';
import {useImportTrades} from '../src/utils/addTrades.js';
import {currentUser, gotExistingTradesArray, existingTradesArray, uploadMfePrices,timeZoneTrade, executions,trades,blotter,pAndL} from '../src/stores/globals.js';
const [ledgerPath,backupDir,runNumber,mode='verify']=process.argv.slice(2);
if(!ledgerPath||!backupDir||!/^\d+$/.test(runNumber)||!['verify','replace'].includes(mode))throw Error('Usage: ledger backup-dir run-number verify|replace');
const ledger=JSON.parse(fs.readFileSync(ledgerPath));
if(ledger.status!=='verified'||!/^apm-[a-f0-9]{64}$/.test(ledger.runId)||!ledger.receiptDigest||!ledger.ledgerDigest)throw Error('Unverified ledger');
const account='SIMULATED GROSS #'+runNumber;
const rows=[];let expectedCount=0,expectedGross=0;
for(const day of ledger.sessions){
 for(const t of day.trades){
  if(t.status!=='closed'||!Array.isArray(t.events))throw Error('Unexpected campaign');
  let shares=0,gross=0;
  for(const e of t.events){
   if(!['buy','add','exit','partial','stop'].includes(e.kind)||!Number.isFinite(e.price)||e.price<=0||!Number.isInteger(e.qty)||e.qty<=0||!e.time.startsWith(day.date))throw Error('Invalid execution');
   const buy=['buy','add'].includes(e.kind), date=day.date.slice(5,7)+'/'+day.date.slice(8,10)+'/'+day.date.slice(0,4),proceeds=e.qty*e.price*(buy?-1:1);
   shares+=buy?e.qty:-e.qty; gross+=proceeds;
   if(shares<0)throw Error('Unexpected short');
   rows.push({Account:account,'T/D':date,'S/D':date,Currency:'USD',Type:'stock',Side:buy?'B':'S',Symbol:t.symbol,Qty:e.qty,Price:e.price,'Exec Time':e.time.slice(11,19),Comm:0,SEC:0,TAF:0,NSCC:0,Nasdaq:0,'ECN Remove':0,'ECN Add':0,'Gross Proceeds':proceeds,'Net Proceeds':proceeds,'Clr Broker':'SIM',Liq:'',Note:'Historical ideal-gross simulation '+ledger.runId});
  }
  if(shares!==0||Math.abs(gross-t.gross)>1e-6)throw Error('Campaign conservation discrepancy');
  expectedCount++;expectedGross+=gross;
 }
}
const client=await MongoClient.connect(process.env.MONGO_URI), db=client.db(process.env.TRADENOTE_DATABASE);
try{
 const users=await db.collection('_User').find({}, {projection:{accounts:1,timeZone:1}}).toArray();
 if(users.length!==1)throw Error('Expected one journal user');
 const user=users[0];currentUser.value={objectId:user._id,timeZone:user.timeZone};timeZoneTrade.value='America/New_York';gotExistingTradesArray.value=true;existingTradesArray.length=0;uploadMfePrices.value=false;
 // Execute the app's native conversion without any existing-position query or writes.
 const fakeParse={Object:{extend:()=>class{}},Query:class{equalTo(){}descending(){}async find(){return []}}};
 await useImportTrades(Papa.unparse(rows),'api','template',fakeParse);
 const actual=Object.values(trades).flat(), gross=actual.reduce((s,t)=>s+t.grossProceeds,0), cents=x=>Math.round(x*100);
 if(actual.length!==expectedCount||cents(gross)!==cents(expectedGross)||actual.some(t=>t.openPosition||t.account!==account||t.grossProceeds!==t.netProceeds)||Object.values(executions).flat().length!==rows.length)throw Error('Native conversion mismatch '+JSON.stringify({actual:actual.length,expectedCount,gross,expectedGross}));
 const byDay=Object.keys(trades).sort();
 const now=new Date(), docs=byDay.map(k=>({_id:createHash('sha256').update(ledger.runId+':'+k).digest('hex').slice(0,10),_p_user:'_User$'+user._id,date:new Date(new Date(Number(k)*1000).toISOString().slice(0,10)),dateUnix:Number(k),openPositions:false,executions:executions[k],trades:trades[k],blotter:blotter[k],pAndL:pAndL[k],_rperm:[user._id],_wperm:[user._id],_acl:{[user._id]:{r:true,w:true}},_created_at:now,_updated_at:now}));
 console.log('VALIDATED',JSON.stringify({tradeDays:docs.length,campaigns:actual.length,executions:rows.length,gross:cents(gross)/100}));
 if(mode==='verify')process.exitCode=0;
 else{
  // Archive every old trade document and the account settings in canonical BSON JSON.
  const prior=await db.collection('trades').find().toArray();
  if(prior.some(d=>d._p_user!=='_User$'+user._id))throw Error('Unexpected other owner');
  const backup={trades:prior,accounts:user.accounts,userId:user._id};
  fs.mkdirSync(backupDir,{recursive:true,mode:0o700});
  const file=backupDir+'/journal-before-'+runNumber+'-'+Date.now()+'.ejson';
  const encoded=BSON.EJSON.stringify(backup,{relaxed:false});fs.writeFileSync(file,encoded,{mode:0o600,flag:'wx'});
  if(BSON.EJSON.stringify(BSON.EJSON.parse(fs.readFileSync(file,'utf8')),{relaxed:false})!==encoded)throw Error('Backup roundtrip mismatch');
  const stage='trades_stage_'+Date.now(), old='trades_old_'+Date.now();
  await db.collection(stage).insertMany(docs);
  if(await db.collection(stage).countDocuments()!==docs.length)throw Error('Stage count mismatch');
  // Preserve original indexes.
  for(const i of await db.collection('trades').indexes()){if(i.name==='_id_')continue;const {key,v,ns,...options}=i;await db.collection(stage).createIndex(key,options)}
  await db.collection('trades').rename(old);
  try{
   await db.collection(stage).rename('trades');
   await db.collection('_User').updateOne({_id:user._id},{$set:{accounts:[{value:account,label:account}]}});
   const saved=await db.collection('trades').find().toArray();
   const savedTrades=saved.flatMap(d=>d.trades);
   if(saved.length!==docs.length||savedTrades.length!==expectedCount||cents(savedTrades.reduce((s,t)=>s+t.grossProceeds,0))!==cents(expectedGross))throw Error('Stored verification failed');
  }catch(e){
   if((await db.listCollections({name:'trades'}).toArray()).length)await db.collection('trades').rename(stage);
   await db.collection(old).rename('trades');
   await db.collection('_User').updateOne({_id:user._id},{$set:{accounts:user.accounts}});
   throw e;
  }
  await db.collection(old).drop();
  console.log('REPLACED',JSON.stringify({backup:file,sha256:createHash('sha256').update(encoded).digest('hex'),priorDays:prior.length,priorTrades:prior.flatMap(d=>d.trades).length,days:docs.length,trades:expectedCount,gross:cents(expectedGross)/100}));
 }
}finally{await client.close()}
