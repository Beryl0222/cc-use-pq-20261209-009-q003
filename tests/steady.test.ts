import test from "node:test";
import assert from "node:assert/strict";
import {mkdtemp,rm,writeFile} from "node:fs/promises";
import {join} from "node:path";
import {tmpdir} from "node:os";
import {Registry} from "../src/lab/registry.js";
import {Ledger} from "../src/lab/ledger.js";
import {Batches} from "../src/tape/transactions.js";
import {LineReader} from "../src/tape/lines.js";
import {ingest} from "../src/office/intake.js";
import {publish,verify} from "../src/office/reports.js";
import {encode} from "../src/tape/transactions.js";
import {configuration,registry,selected} from "./fixture.js";

function submit(data:Buffer,model:Registry=registry(),ledger=new Ledger(model)){
  const reader=new LineReader();
  const batches=new Batches(packet=>ledger.submit(packet));
  reader.push(data,line=>batches.push(line));
  reader.finish();
  batches.finish(reader.position);
  return ledger;
}

const steadyHeader={run:"Trial1",bench:"BenchA",specimen:"Cooler1",protocol:"SteadyStandard",
  meter:"MeterA",started:1000,seq:1};

function steadyTrial(points:Array<{tick:number;mw:number;mc:number}>){
  return encode(steadyHeader,points,["稳态试验"],"close","\n");
}

function steady(result:ReturnType<Ledger["results"]>[number]){
  return result.phases.find(p=>p.id==="Steady")!;
}

test("预热久于固定起点时，稳态在满足持续时间后回顾确认并从候选起点计量",()=>{
  const measure=[
    {tick:0,mw:400,mc:21000},{tick:2000,mw:400,mc:21000},{tick:4000,mw:400,mc:21000},
    {tick:5000,mw:600,mc:27000},{tick:6000,mw:500,mc:21000},{tick:7000,mw:510,mc:21000},
    {tick:8000,mw:505,mc:21000},{tick:9000,mw:500,mc:21000},{tick:10000,mw:500,mc:21000}
  ];
  const result=submit(steadyTrial(measure)).result("Trial1");
  const phase=steady(result);
  assert.equal(result.state,"eligible");
  assert.deepEqual(phase.steady!.segments.map(s=>[s.from,s.to,s.confirmedAt,s.covered,s.mwms]),
    [[6000,10000,8000,4000,2_015_000]]);
  assert.equal(phase.covered,4000);
  assert.equal(phase.mwms,2_015_000);
  assert.deepEqual(phase.steady!.exclusions.map(e=>[e.from,e.to,e.code]),
    [[4000,5000,"steady_temperature"],[5000,6000,"steady_pending"]]);
  assert.equal(result.notes.filter(n=>n.code.startsWith("steady_")).length,0);
  assert.equal(result.mwms,1_600_000+2_015_000);
});

test("稳态后越界并恢复时保留两段独立时段，不能拼接成连续有效期",()=>{
  const measure=[
    {tick:0,mw:400,mc:21000},{tick:2000,mw:400,mc:21000},{tick:4000,mw:500,mc:21000},
    {tick:5000,mw:500,mc:21000},{tick:6000,mw:500,mc:21000},{tick:7000,mw:500,mc:27000},
    {tick:8000,mw:500,mc:21000},{tick:9000,mw:500,mc:21000},{tick:10000,mw:500,mc:21000}
  ];
  const result=submit(steadyTrial(measure)).result("Trial1");
  const phase=steady(result);
  assert.equal(result.state,"needs_review");
  assert.deepEqual(phase.steady!.segments.map(s=>[s.from,s.to]),[[4000,6000],[8000,10000]]);
  assert.deepEqual(phase.steady!.exclusions.map(e=>[e.from,e.to,e.code]),
    [[6000,7000,"steady_temperature"],[7000,8000,"steady_pending"]]);
  assert.ok(result.notes.some(n=>n.code==="steady_interrupted"));
  // 两段电量分别保留，区间之间断开。
  assert.equal(phase.covered,4000);
  assert.equal(phase.mwms,2_000_000);
  assert.ok(phase.intervals.every((row,index)=>index===0||row.from>=phase.intervals[index-1].to));
});
test("直到阶段结束都未确认稳态时不出结论，全程登记为可核查的排除原因",()=>{
  const measure=[
    {tick:0,mw:400,mc:21000},{tick:2000,mw:400,mc:21000},{tick:4000,mw:600,mc:21000},
    {tick:5000,mw:480,mc:21000},{tick:6000,mw:600,mc:21000},{tick:7000,mw:480,mc:21000},
    {tick:8000,mw:600,mc:21000},{tick:9000,mw:480,mc:21000},{tick:10000,mw:600,mc:21000}
  ];
  const result=submit(steadyTrial(measure)).result("Trial1");
  const phase=steady(result);
  assert.equal(result.state,"needs_review");
  assert.equal(phase.steady!.segments.length,0);
  assert.equal(phase.covered,0);
  assert.equal(phase.mwms,0);
  const excluded=phase.steady!.exclusions.reduce((sum,e)=>sum+e.to-e.from,0);
  assert.equal(excluded,6000);
  assert.ok(phase.steady!.exclusions.some(e=>e.code==="steady_power"));
  assert.deepEqual([...new Set(phase.steady!.exclusions.map(e=>e.code))].sort(),
    ["steady_pending","steady_power"]);
  assert.ok(result.notes.some(n=>n.code==="steady_unconfirmed"));
});

test("功率波动恰好等于登记范围可以确认稳态，超出一毫瓦则不能",()=>{
  const base=[
    {tick:0,mw:400,mc:21000},{tick:2000,mw:400,mc:21000},{tick:4000,mw:500,mc:21000},
    {tick:6000,mw:550,mc:21000},{tick:8000,mw:500,mc:21000},{tick:10000,mw:500,mc:21000}
  ];
  const accepted=submit(steadyTrial(base)).result("Trial1");
  assert.equal(accepted.state,"eligible");
  assert.deepEqual(steady(accepted).steady!.segments.map(s=>[s.from,s.to]),[[4000,10000]]);
  const over=base.map(p=>({...p}));
  over[3]={tick:6000,mw:551,mc:21000};
  const rejected=submit(steadyTrial(over)).result("Trial1");
  assert.equal(rejected.state,"needs_review");
  assert.equal(steady(rejected).steady!.segments.length,0);
  assert.ok(rejected.notes.some(n=>n.code==="steady_unconfirmed"));
});

test("超过最大采样间隔的缺口断开候选，恢复后满足持续时间的时段另行计量",()=>{
  const measure=[
    {tick:0,mw:400,mc:21000},{tick:2000,mw:400,mc:21000},{tick:4000,mw:500,mc:21000},
    {tick:5000,mw:500,mc:21000},{tick:8000,mw:500,mc:21000},
    {tick:9000,mw:500,mc:21000},{tick:10000,mw:500,mc:21000}
  ];
  const result=submit(steadyTrial(measure)).result("Trial1");
  const phase=steady(result);
  assert.equal(result.state,"eligible");
  assert.deepEqual(phase.steady!.segments.map(s=>[s.from,s.to,s.confirmedAt]),
    [[8000,10000,10000]]);
  assert.deepEqual(phase.steady!.exclusions.map(e=>[e.from,e.to,e.code]),
    [[4000,5000,"steady_pending"],[5000,8000,"steady_gap"]]);
  assert.equal(phase.covered,2000);
});

test("缺口后剩余时间不足以确认时，本次试验不能出具稳态结论",()=>{
  const measure=[
    {tick:0,mw:400,mc:21000},{tick:2000,mw:400,mc:21000},{tick:4000,mw:500,mc:21000},
    {tick:5000,mw:500,mc:21000},{tick:10000,mw:500,mc:21000}
  ];
  const result=submit(steadyTrial(measure)).result("Trial1");
  const phase=steady(result);
  assert.equal(result.state,"needs_review");
  assert.equal(phase.steady!.segments.length,0);
  assert.ok(phase.steady!.exclusions.some(e=>e.code==="steady_gap"));
  assert.ok(result.notes.some(n=>n.code==="steady_unconfirmed"));
});

test("无效读数隔开的两侧候选不会被连成一段",()=>{
  const measure=[
    {tick:0,mw:400,mc:21000},{tick:2000,mw:400,mc:21000},{tick:4000,mw:500,mc:21000},
    {tick:5000,mw:10000,mc:21000},{tick:6000,mw:500,mc:21000},
    {tick:8000,mw:500,mc:21000},{tick:10000,mw:500,mc:21000}
  ];
  const result=submit(steadyTrial(measure)).result("Trial1");
  const phase=steady(result);
  // 故障读数本身按校准规则登记为待复核，但稳态引擎仍只承认断开后的独立时段。
  assert.equal(result.state,"needs_review");
  assert.ok(result.notes.some(n=>n.code==="sensor_range"));
  assert.ok(!result.notes.some(n=>n.code==="steady_interrupted"||n.code==="steady_unconfirmed"));
  assert.ok(phase.steady!.exclusions.some(e=>e.code==="steady_blocked"));
  assert.deepEqual(phase.steady!.segments.map(s=>[s.from,s.to]),[[6000,10000]]);
  assert.deepEqual(phase.steady!.exclusions.map(e=>[e.from,e.to,e.code]),
    [[4000,6000,"steady_blocked"]]);
  assert.equal(phase.covered,4000);
});

test("确认前的其他排除不阻断后来满足条件的稳态，排除原因仍可核查",()=>{
  const measure=[
    {tick:0,mw:400,mc:21000},{tick:2000,mw:400,mc:21000},{tick:4000,mw:500,mc:27000},
    {tick:5000,mw:500,mc:21000},{tick:6000,mw:500,mc:21000},
    {tick:8000,mw:500,mc:21000},{tick:10000,mw:500,mc:21000}
  ];
  const result=submit(steadyTrial(measure)).result("Trial1");
  const phase=steady(result);
  assert.equal(result.state,"eligible");
  assert.deepEqual(phase.steady!.segments.map(s=>[s.from,s.to]),[[5000,10000]]);
  assert.deepEqual(phase.steady!.exclusions.map(e=>[e.from,e.to,e.code]),
    [[4000,5000,"steady_pending"]]);
});

test("同一完整试验在任意分块下的稳态结论、排除原因和签发结果一致",async()=>{
  const measure=[
    {tick:0,mw:400,mc:21000},{tick:2000,mw:400,mc:21000},{tick:4000,mw:400,mc:21000},
    {tick:5000,mw:600,mc:27000},{tick:6000,mw:500,mc:21000},{tick:7000,mw:510,mc:21000},
    {tick:8000,mw:505,mc:21000},{tick:9000,mw:500,mc:21000},{tick:10000,mw:500,mc:21000}
  ];
  const root=await mkdtemp(join(tmpdir(),"steady-chunk-"));
  try{
    const path=join(root,"steady.log");
    await writeFile(path,steadyTrial(measure));
    const reference=await ingest(path,registry(),8192);
    const widths=[1,2,3,7,19,64,1024,32768];
    for(const width of widths){
      const other=await ingest(path,registry(),width);
      assert.deepEqual(other.ledger.result("Trial1").phases,reference.ledger.result("Trial1").phases);
      assert.deepEqual(other.ledger.result("Trial1").notes,reference.ledger.result("Trial1").notes);
      assert.deepEqual(publish(other,selected),publish(reference,selected));
    }
    const report=publish(reference,selected);
    assert.equal(verify(await ingest(path,registry(),1),report).verified,true);
  }finally{
    await rm(root,{recursive:true,force:true});
  }
});

test("登记校验拒绝超过阶段长度的持续时间和缺字段的稳态规则",()=>{
  const tooLong=configuration();
  tooLong.protocols[1].phases[1].steady={holdMs:6001,spreadMw:50};
  assert.throws(()=>new Registry(tooLong),{code:"number"});
  const missing=configuration() as unknown as {protocols:Array<{phases:Array<Record<string,unknown>>}>};
  missing.protocols[1].phases[1].steady={holdMs:2000};
  assert.throws(()=>new Registry(missing),{code:"fields"});
});

test("温度带边界取闭区间，贴边读数仍可确认稳态",()=>{
  const measure=[
    {tick:0,mw:400,mc:21000},{tick:2000,mw:400,mc:21000},{tick:4000,mw:500,mc:18000},
    {tick:6000,mw:500,mc:26000},{tick:8000,mw:500,mc:21000},{tick:10000,mw:500,mc:21000}
  ];
  const result=submit(steadyTrial(measure)).result("Trial1");
  assert.equal(result.state,"eligible");
  assert.deepEqual(steady(result).steady!.segments.map(s=>[s.from,s.to]),[[4000,10000]]);
  assert.equal(steady(result).steady!.exclusions.length,0);
});

test("稳态阶段完全没有读数时不崩溃，按未确认处理",()=>{
  const measure=[{tick:0,mw:400,mc:21000},{tick:2000,mw:400,mc:21000}];
  const result=submit(steadyTrial(measure)).result("Trial1");
  const phase=steady(result);
  assert.equal(result.state,"needs_review");
  assert.equal(phase.steady!.segments.length,0);
  assert.deepEqual(phase.steady!.exclusions.map(e=>[e.from,e.to,e.code]),
    [[4000,10000,"steady_pending"]]);
  assert.ok(result.notes.some(n=>n.code==="steady_unconfirmed"));
  assert.ok(!result.notes.some(n=>n.tick===4000&&n.code==="missing_coverage"));
});

test("稳态电量超过阶段限值时为超限而非待复核，排除原因仍完整",()=>{
  const raw=configuration();
  raw.protocols[1].phases[1].maxMwms=100;
  const measure=[
    {tick:0,mw:400,mc:21000},{tick:2000,mw:400,mc:21000},{tick:4000,mw:500,mc:21000},
    {tick:6000,mw:500,mc:21000},{tick:8000,mw:500,mc:21000},{tick:10000,mw:500,mc:21000}
  ];
  const result=submit(steadyTrial(measure),new Registry(raw)).result("Trial1");
  assert.equal(result.state,"over_limit");
  assert.ok(result.notes.some(n=>n.code==="phase_limit"));
  assert.equal(steady(result).mwms,3_000_000);
});

test("两段断开稳态的区间电量分别可复算，且不跨排除段",()=>{
  const measure=[
    {tick:0,mw:400,mc:21000},{tick:2000,mw:400,mc:21000},{tick:4000,mw:500,mc:21000},
    {tick:5000,mw:500,mc:21000},{tick:6000,mw:500,mc:21000},{tick:7000,mw:500,mc:27000},
    {tick:8000,mw:500,mc:21000},{tick:9000,mw:500,mc:21000},{tick:10000,mw:500,mc:21000}
  ];
  const result=submit(steadyTrial(measure)).result("Trial1");
  const phase=steady(result);
  assert.deepEqual(phase.steady!.segments.map(s=>s.mwms),[1_000_000,1_000_000]);
  assert.equal(phase.mwms,2_000_000);
  // 排除区间 [7000,8000) 内不存在任何计量区间，且各区间互不交叠。
  assert.ok(phase.intervals.every(row=>row.to<=7000||row.from>=8000));
  assert.ok(phase.intervals.every((row,index)=>index===0||row.from>=phase.intervals[index-1].to));
});
