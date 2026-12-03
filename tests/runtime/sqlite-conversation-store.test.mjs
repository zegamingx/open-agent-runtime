import test from "node:test";
import assert from "node:assert/strict";
import Database from "better-sqlite3";
import { readFileSync, mkdtempSync, rmSync, statSync } from "node:fs";
import { join } from "node:path";
import { tmpdir } from "node:os";
import { randomBytes } from "node:crypto";
import { ConversationConflictError, ConversationIntegrityError, SqliteConversationStore } from "../../src/index.ts";

function directory(){return mkdtempSync(join(tmpdir(),"oar-conversations-"));}
function open(dir,key){return new SqliteConversationStore({databasePath:join(dir,"conversations.sqlite"),encryptionKey:key});}
function identity(overrides={}){return {conversationId:"conversation-001",userId:"user-001",agentId:"agent.default",providerId:"test-provider",...overrides};}

test("encrypts conversation and task checkpoints across restarts",()=>{
 const dir=directory(),key=randomBytes(32),store=open(dir,key),createdAtMs=1_800_000_000_000;
 store.createConversation({...identity(),createdAtMs,messages:[
  {role:"user",content:"sensitive prompt phrase"},{role:"assistant",content:"sensitive response phrase"},
 ]});
 store.createTask({taskId:"task-001",...identity(),phase:"provider-pending",createdAtMs,checkpoint:{step:1}});
 if (process.platform !== "win32") {
  assert.equal(statSync(join(dir,"conversations.sqlite")).mode & 0o077,0);
 }
 assert.equal(store.listRecoverableTasks({userId:"user-001",agentId:"agent.default"}).length,1);
 store.close();
 const raw=readFileSync(join(dir,"conversations.sqlite"));
 assert.equal(raw.includes(Buffer.from("sensitive prompt phrase")),false);
 assert.equal(raw.includes(Buffer.from("sensitive response phrase")),false);
 const reopened=open(dir,key);
 assert.deepEqual(reopened.getConversation(identity()).messages.map(m=>m.content),["sensitive prompt phrase","sensitive response phrase"]);
 assert.equal(reopened.getTask("task-001",{userId:"user-001",agentId:"agent.default"}).checkpoint.step,1);
 reopened.close();rmSync(dir,{recursive:true,force:true});
});

test("atomically checkpoints conversation and task with optimistic revisions",()=>{
 const dir=directory(),store=open(dir,randomBytes(32)),createdAtMs=1_800_000_000_000;
 store.createConversation({...identity(),createdAtMs,messages:[{role:"user",content:"first"}]});
 store.createTask({taskId:"task-001",...identity(),phase:"provider-pending",createdAtMs,checkpoint:{step:1}});
 const result=store.checkpoint({
  conversation:{...identity(),expectedRevision:1,messages:[{role:"user",content:"first"},{role:"assistant",content:"second"}]},
  task:{taskId:"task-001",userId:"user-001",agentId:"agent.default",providerId:"test-provider",
   expectedRevision:1,status:"running",phase:"awaiting-provider",checkpoint:{step:2}},
  updatedAtMs:createdAtMs+5,
 });
 assert.equal(result.conversation.revision,2);assert.equal(result.task.revision,2);
 assert.equal(store.getConversation(identity()).messages.length,2);
 assert.equal(store.getTask("task-001",{userId:"user-001",agentId:"agent.default"}).checkpoint.step,2);
 assert.throws(()=>store.checkpoint({
  conversation:{...identity(),expectedRevision:1,messages:[]},
  task:{taskId:"task-001",userId:"user-001",agentId:"agent.default",providerId:"test-provider",
   expectedRevision:2,status:"running",phase:"awaiting-provider",checkpoint:{step:3}},
  updatedAtMs:createdAtMs+10,
 }),ConversationConflictError);
 assert.equal(store.getConversation(identity()).revision,2);
 store.close();rmSync(dir,{recursive:true,force:true});
});

test("authenticates encrypted rows and rejects incorrect keys",()=>{
 const dir=directory(),key=randomBytes(32),store=open(dir,key);
 store.createConversation({...identity(),createdAtMs:1_800_000_000_000,messages:[{role:"user",content:"private"}]});
 store.close();
 const wrong=open(dir,randomBytes(32));
 assert.throws(()=>wrong.getConversation(identity()),ConversationIntegrityError);
 wrong.close();
 const db=new Database(join(dir,"conversations.sqlite"));
 db.prepare("UPDATE oar_conversations SET user_id=? WHERE conversation_id=?").run("user-002","conversation-001");
 db.close();
 const reopened=open(dir,key);
 assert.equal(reopened.getConversation(identity()),undefined);
 assert.throws(()=>reopened.getConversation(identity({userId:"user-002"})),ConversationIntegrityError);
 reopened.close();rmSync(dir,{recursive:true,force:true});
});

test("scopes recovery tasks to owner and validates task transitions",()=>{
 const dir=directory(),store=open(dir,randomBytes(32)),createdAtMs=1_800_000_000_000;
 store.createConversation({...identity(),createdAtMs,messages:[]});
 store.createTask({taskId:"task-001",...identity(),phase:"tool-dispatching",createdAtMs,checkpoint:{requestId:"req-001"}});
 assert.equal(store.getTask("task-001",{userId:"user-002",agentId:"agent.default"}),undefined);
 const checkpoint=store.checkpoint({
  conversation:{...identity(),expectedRevision:1,messages:[]},
  task:{taskId:"task-001",userId:"user-001",agentId:"agent.default",providerId:"test-provider",
   expectedRevision:1,status:"needs-attention",phase:"tool-dispatching",checkpoint:{requestId:"req-001"}},
  updatedAtMs:createdAtMs+1,
 });
 assert.equal(checkpoint.task.status,"needs-attention");
 const tasks=store.listRecoverableTasks({userId:"user-001",agentId:"agent.default",limit:10});
 assert.equal(tasks.length,1);assert.equal(tasks[0].phase,"tool-dispatching");
 assert.equal(tasks[0].status,"needs-attention");
 assert.throws(()=>store.listRecoverableTasks({userId:"user-001",agentId:"agent.default",limit:501}),RangeError);
 assert.throws(()=>store.createTask({taskId:"task-002",...identity(),phase:"terminal",createdAtMs,checkpoint:{}}),TypeError);
 store.close();rmSync(dir,{recursive:true,force:true});
});

test("claims recovery tasks atomically and refuses a live competing lease", () => {
 const dir=directory(),store=open(dir,randomBytes(32)),createdAtMs=1_800_000_000_000;
 store.createConversation({...identity(),createdAtMs,messages:[{role:"user",content:"resume"}]});
 const task=store.createTask({taskId:"task-claim",...identity(),phase:"provider-pending",createdAtMs,checkpoint:{schemaVersion:1}});
 const claim=store.claimRecovery({
  taskId:task.taskId,userId:task.userId,agentId:task.agentId,providerId:task.providerId,
  expectedRevision:task.revision,nowMs:createdAtMs+1,expiresAtMs:createdAtMs+60_001,token:"claim-1",
 });
 assert.equal(claim.revision,2);
 assert.equal(claim.checkpoint.recoveryLease.token,"claim-1");
 assert.throws(()=>store.claimRecovery({
  taskId:task.taskId,userId:task.userId,agentId:task.agentId,providerId:task.providerId,
  expectedRevision:claim.revision,nowMs:createdAtMs+2,expiresAtMs:createdAtMs+60_002,token:"claim-2",
 }),ConversationConflictError);
 assert.equal(store.getTask(task.taskId,{userId:task.userId,agentId:task.agentId}).checkpoint.recoveryLease.token,"claim-1");
 store.close();rmSync(dir,{recursive:true,force:true});
});

test("rejects malformed message shapes",()=>{
 const dir=directory(),store=open(dir,randomBytes(32));
 assert.throws(()=>store.createConversation({...identity(),createdAtMs:1_800_000_000_000,
  messages:[{role:"system",content:"bad",unexpected:true}]}),TypeError);
 store.close();rmSync(dir,{recursive:true,force:true});
});
