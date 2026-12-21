'use strict';
// Economy v2 pilot. Ordinary cloud rewards remain compatible until all clients
// are migrated; telemetry is observational and never rejects a valid save.
const {MB,bump,clone}=require('./boss-engine');
const crypto=require('node:crypto');
const currencies=['gems','ore','sparks','ccoin'];
function fail(code,status=400){const e=Error(code);e.code=code;e.status=status;throw e;}
function donationCount(n){if(!Number.isSafeInteger(n)||n<1||n>50)fail('bad_count');return n;}
function receiptId(pid,tx){if(typeof tx!=='string'||!/^[a-zA-Z0-9_-]{16,80}$/.test(tx))fail('bad_tx_id');return 'don_'+crypto.createHash('sha256').update(JSON.stringify([pid,tx])).digest('hex');}
function prepareDonation(save,clan,pid,count,addClanExp){
  count=donationCount(count);
  const data=clone(save),next=clone(clan);
  const m=next.members.find(x=>x.id===pid);
  if(!m)fail('not_member',403);
  const cost=MB.CLAN.donateOre*count;
  if(!Number.isSafeInteger(data.ore)||data.ore<cost)fail('not_enough_ore');
  data.ore-=cost;
  m.contrib=(m.contrib||0)+10*count;next.actPts=(next.actPts||0)+10*count;
  addClanExp(next,MB.CLAN.donateExp*count);
  // Existing clients already understand the remote transaction revision.
  // Leave key balances untouched and preserve payment receipt markers.
  bump(data);next.updatedAt=Date.now();
  return {data,clan:next,reward:{cost,expGain:MB.CLAN.donateExp*count,actGain:10*count}};
}
function delta(before,after){
  if(!before||!after)return null;
  const out={};
  for(const k of currencies){
    if(Number.isSafeInteger(before[k])&&Number.isSafeInteger(after[k])&&before[k]!==after[k])out[k]=after[k]-before[k];
  }
  return Object.keys(out).length?out:null;
}
module.exports={donationCount,receiptId,prepareDonation,delta};
