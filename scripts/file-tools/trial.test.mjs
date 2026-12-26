import assert from "node:assert/strict";
import { existsSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import {tmpdir} from "node:os";
import {join} from "node:path";
import test from "node:test";
import {measure, run, report, summary, slotDirectory} from "./trial.mjs";
import {withWorker} from "./worker.mjs";

const start=Date.parse("2026-12-27T15:00:00Z");
const usage={input_tokens:5,cache_read_input_tokens:3,cache_creation_input_tokens:2};
function scratch(t){
 const home=mkdtempSync(join(tmpdir(),"pilot-"));
 t.after(()=>rmSync(home,{recursive:true,force:true}));
 return home;
}

test("clones share reservations and damaged results never count as savings",t=>{
 const home=scratch(t);
 const slots=slotDirectory(home);
 assert.equal(slots,join(home,".cache/agentbrew/file-tools-trial/slots"));
 let calls=0;
 const attempt=({tools},i)=>{
   calls++;
   assert.equal(readFileSync(join(slots,String(i)),"utf8"),"");
   return {pass:true,tools,ms:1,...measure({usage,num_turns:4})};
 };
 assert.throws(()=>run(home,start,attempt),/window/);
 assert.equal(calls,0);
 run(home,start+1,attempt);
 const rows=report(slots);
 assert.deepEqual(measure({usage,num_turns:4}),{input:10,uncached:5,cacheReads:3,cacheWrites:2,steps:4});
 for (const arm of summary(rows)) {
   assert.deepEqual([arm.input,arm.uncached,arm.cacheReads,arm.cacheWrites],[100,50,30,20]);
 }
 writeFileSync(join(slots,"0"),"");
 writeFileSync(join(slots,"1"),"{");
 writeFileSync(join(slots,"0.partial"),"{");
 run(home,start+1,attempt);
 assert.equal(calls,30);
 for(const row of report(slots).slice(0,2)){
   assert.equal(row.pass,false);
   for(const key of ["input","uncached","cacheReads","cacheWrites","steps","ms"])assert.equal(row[key],null);
 }
 assert.equal(summary(report(slots))[0].savedPercent,null);
});

test("no Claude launch on missing isolation or unverified fresh sign-in",()=>{
 for(const failure of ["run","login","status"]){
   let ran=false;
   const fake=(cmd,args,opts)=>{
     assert.equal(cmd,"docker");
     assert.deepEqual(Object.keys(opts.env).sort(),["DOCKER_CONFIG","HOME","PATH","TMPDIR"]);
     assert.ok(existsSync(opts.env.HOME));
     assert.ok(!args.includes("-p"));
     if(args.includes(failure))return {status:1};
     if(args[0]==="run"){
       assert.ok(args.includes("--read-only"));
       assert.ok(!args.includes("--volume"));
       return {status:0,stdout:"a".repeat(64)};
     }
     return {status:0,stdout:"{}"};
   };
   assert.throws(()=>withWorker(()=>{ran=true},fake));
   assert.equal(ran,false);
 }
});
