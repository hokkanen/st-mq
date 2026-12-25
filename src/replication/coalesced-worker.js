import { parentPort, workerData } from 'node:worker_threads';
import { createHash } from 'node:crypto';
import { openSync, closeSync, readSync, writeSync, fsyncSync, unlinkSync, renameSync, mkdirSync } from 'node:fs';
import { StringDecoder } from 'node:string_decoder';
import { dirname, join } from 'node:path';
import { yieldToController } from '../recovery/scheduler.js';
import { storageStep } from '../storage/worker-admission.js';
import { Store } from '../storage/store.js';
import { MAX_COMMIT_BYTES, validCheckpoint, matchingCheckpoint } from '../storage/journal.js';
import { enrollJournalPeer, peerAnchor, validatePeerTransferExport, preparePeerTransfer, peerTransferRows, acknowledgePeer,
  applyPeerTransfer, acceptPeerCheckpoint, rewindPeer, releasePeerSource } from '../storage/journal-peer.js';
import { PEER_TRANSFER_VERSION, PEER_TRANSFER_FIELDS, validPeerSourceClocks } from './peer-transfer-contract.js';
import { databaseErrorDetails } from '../storage/database-errors.js';
import { storageFailure } from './storage-failure.js';

const invalid=()=>{throw Object.assign(new Error('Invalid consolidated transfer'),{code:'journal_peer_invalid'});};
const UUID=/^[a-f0-9]{8}-[a-f0-9]{4}-[a-f0-9]{4}-[a-f0-9]{4}-[a-f0-9]{12}$/;
const headerFields=PEER_TRANSFER_FIELDS;
const publicMetadata=value=>Object.fromEntries(headerFields.map(key=>[key,value[key]]));
function writeAll(fd,bytes) { let offset=0;while(offset<bytes.length) offset+=writeSync(fd,bytes,offset,bytes.length-offset); }
function* lines(path) {
  const fd=openSync(path,'r'),buffer=Buffer.alloc(64*1024),decoder=new StringDecoder('utf8');let pending='';
  try {
    for(;;) {
      const length=readSync(fd,buffer,0,buffer.length,null);
      if(!length) break;
      // Decoder preserves a multibyte codepoint split between disk reads.
      pending+=decoder.write(buffer.subarray(0,length));
      for(;;) {
        const end=pending.indexOf('\n');if(end<0) break;
        const line=pending.slice(0,end);pending=pending.slice(end+1);
        if(Buffer.byteLength(line)>MAX_COMMIT_BYTES) invalid();
        yield line;
      }
      if(Buffer.byteLength(pending)>MAX_COMMIT_BYTES) invalid();
    }
    pending+=decoder.end();if(pending) invalid();
  } finally {closeSync(fd);}
}
function fileRows(path,expected) {
  const iterator=lines(path),first=iterator.next();
  try {
    let header;try{header=JSON.parse(first.value);}catch{invalid();}
    if(first.done || !header || header.version!==PEER_TRANSFER_VERSION || !validPeerSourceClocks(header) || header.mode!=='peer' || !validCheckpoint(header.base) || !validCheckpoint(header.target)
      || !Object.keys(header).every(key=>['version','mode',...headerFields].includes(key))
      || header.id!==expected.id || !matchingCheckpoint(header.base,expected.base) || !matchingCheckpoint(header.target,expected.target)
      || header.sourceStartedAt!==expected.sourceStartedAt || header.sourceAt!==expected.sourceAt
      || header.contentHash!==expected.contentHash || header.rows!==expected.rows) invalid();
  }catch(error){iterator.return();throw error;}
  const rows=(function*(){try{let count=0;for(const line of iterator){let value;try{value=JSON.parse(line);}catch{invalid();}count++;yield value;}
    if(count!==expected.rows) invalid();}finally{iterator.return();}})();
  return {rows,close:()=>iterator.return()};
}

let store;
try {
  const {operation,dbPath}=workerData;
  if(operation==='lineage') {
    const stamp=workerData.value;
    if(!stamp || typeof stamp!=='object' || Array.isArray(stamp) || Object.keys(stamp).sort().join(',')!=='epoch,sequence,token'
      || typeof stamp.epoch!=='string' || typeof stamp.token!=='string' || !UUID.test(stamp.epoch) || !UUID.test(stamp.token)
      || !Number.isSafeInteger(stamp.sequence) || stamp.sequence<0
      || !Number.isSafeInteger(workerData.at) || workerData.at<0) invalid();
  }
  store=storageStep(()=>new Store(dbPath,{readOnly:operation==='anchor'||operation==='checkpoint'&&!workerData.enroll,
    managedCheckpoints:workerData.managedCheckpoints}));
  let value;
  if(operation==='anchor') value=storageStep(()=>peerAnchor(store.db));
  else if(operation==='checkpoint') {
    value=storageStep(()=>{if(workerData.enroll)enrollJournalPeer(store.db);return store.checkpoint();});
  }
  else if(operation==='enroll') value=storageStep(()=>enrollJournalPeer(store.db,{checkpoint:workerData.checkpoint}));
  else if(operation==='accept') value=storageStep(()=>acceptPeerCheckpoint(store.db,{checkpoint:workerData.checkpoint}));
  else if(operation==='lineage') {
    const stamp=workerData.value;
    storageStep(()=>store.transaction(()=>store.db.prepare(`INSERT INTO state(key,value,updated_at) VALUES('pairing-lineage',?,?)
      ON CONFLICT(key) DO UPDATE SET value=excluded.value,updated_at=excluded.updated_at`)
      .run(JSON.stringify(stamp),workerData.at)));
    value=true;
  }
  else if(operation==='release-source') value=storageStep(()=>releasePeerSource(store.db,{sourcePath:workerData.sourcePath}));
  else if(operation==='rewind') value=storageStep(()=>rewindPeer(store.db,{checkpoint:workerData.checkpoint}));
  else if(operation==='acknowledge') {
    do { value=storageStep(()=>acknowledgePeer(store.db,{checkpoint:workerData.checkpoint,limit:16,maxBytes:128*1024}));if(!value.complete) await yieldToController(); } while(!value.complete);
  } else if(operation==='export') {
    storageStep(()=>validatePeerTransferExport(store.db,workerData));
    const anchor=storageStep(()=>peerAnchor(store.db));
    if(anchor?.pending && matchingCheckpoint(workerData.after,anchor.pending.target)) {
      do {value=storageStep(()=>acknowledgePeer(store.db,{checkpoint:workerData.after,limit:16,maxBytes:128*1024}));if(!value.complete) await yieldToController();} while(!value.complete);
    }
    const metadata=preparePeerTransfer(store.db,{after:workerData.after,sourcePath:workerData.sourcePath,sourceSnapshot:workerData.sourceSnapshot,refresh:workerData.refresh,step:storageStep});
    const directory=workerData.directory;
    storageStep(()=>mkdirSync(directory,{recursive:true,mode:0o700}));
    const path=join(directory,`peer-${metadata.id}.changes`),temporary=`${path}.partial`;
    // Recreate the bounded-memory wire file from the durable private delivery
    // snapshot after an interrupted response or receiver restart.
    storageStep(()=>{try {unlinkSync(temporary);}catch(error){if(error.code!=='ENOENT')throw error;}});
    const fd=storageStep(()=>openSync(temporary,'wx',0o600)),hash=createHash('sha256');let bytes=0;
    const write=value=>{const chunk=Buffer.from(`${JSON.stringify(value)}\n`);writeAll(fd,chunk);hash.update(chunk);bytes+=chunk.length;};
    try {
      storageStep(()=>write({mode:'peer',...publicMetadata(metadata)}));
      let afterOrdinal=-1,count=0;
      for(;;) {
        const rows=storageStep(()=>peerTransferRows(store.db,{id:metadata.id,afterOrdinal,limit:16,maxBytes:128*1024}));if(!rows.length)break;
        storageStep(()=>{
          for(const row of rows){write(row.change);afterOrdinal=row.ordinal;count++;}
          // The durable spool can recreate this unpublished wire file.
          // Publish only after the final file and directory sync below.
        });
      }
      if(count!==metadata.rows) invalid();
      storageStep(()=>fsyncSync(fd));
    } finally {storageStep(()=>closeSync(fd));}
    storageStep(()=>{renameSync(temporary,path);const parent=openSync(dirname(path),'r');try{fsyncSync(parent);}finally{closeSync(parent);}});
    value={...publicMetadata(metadata),bytes,digest:hash.digest('hex')};
  } else if(operation==='apply') {
    const input=fileRows(workerData.path,workerData.metadata);
    try{value=storageStep(()=>applyPeerTransfer(store.db,{...publicMetadata(workerData.metadata),changes:input.rows}));}
    finally{input.close();}
  } else invalid();
  parentPort.postMessage({ok:true,value});
} catch(error) {
  const details=databaseErrorDetails(error),code=details?.code ?? (/^journal_[a-z_]+$/.test(error?.code ?? '') ? error.code : storageFailure(error) ? 'storage_failed' : 'verification_failed');
  parentPort.postMessage({ok:false,error:{code,...details}});
} finally {if(store)storageStep(()=>store.close());}
