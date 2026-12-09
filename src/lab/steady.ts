import {type Corrected,type Note} from "./calibration.js";
import {type Phase,type SteadyRule} from "./registry.js";
import {type PhaseResult,type Slice} from "./energy.js";
import {type Source} from "../tape/lines.js";

export interface SteadySegment {
  from:number;
  to:number;
  confirmedAt:number;
  source:Source;
  covered:number;
  mwms:number;
}

export interface SteadyExclusion {
  from:number;
  to:number;
  code:string;
  at:number;
  tick:number|null;
  message:string;
}

export interface SteadyDetail {
  holdMs:number;
  spreadMw:number;
  segments:SteadySegment[];
  exclusions:SteadyExclusion[];
}

const exclusionMessages:Record<string,string>={
  steady_pending:"候选时段尚未积累够登记的稳态持续时间，不并入稳态计量",
  steady_temperature:"候选或已确认时段越过登记温度带，断开后重新取得的稳态单独计量",
  steady_power:"候选时段功率波动超过登记范围，不能据此确认稳态",
  steady_gap:"相邻读数间隔超出登记上限，稳态候选在缺口处断开",
  steady_blocked:"无效读数打断稳态候选，两侧读数不能直接相连"
};

function exclusion(from:number,to:number,code:string,source:Source):SteadyExclusion{
  return {from,to,code,at:source.from,tick:from===to?from:null,message:exclusionMessages[code]};
}

function spread(points:Corrected[],start:number,end:number){
  let minimum=Infinity;
  let maximum=-Infinity;
  for(let i=start;i<end;i++){
    minimum=Math.min(minimum,points[i].mw);
    maximum=Math.max(maximum,points[i].mw);
  }
  return maximum-minimum;
}

function inBand(point:Corrected,phase:Phase){
  return point.mc>=phase.minMc&&point.mc<=phase.maxMc;
}

/**
 * 稳态阶段只计量已经确认的稳态时段。确认是回顾式的：某个候选只有在之后的
 * 读数证明其连续落入温度带且功率波动不超过登记范围、并持续满 holdMs 后才
 * 成立，因此稳态起点可以早于确认时刻。任何越界、超差、缺口或无效读数都会
 * 断开当前候选，断开后重新取得的稳态保留为独立时段，不能拼成一次连续有效期。
 * 确认之前被排除的逐段原因保留为可核查记录，但不阻止之后才成立的稳态出报告。
 */
export function runSteady(phase:Phase,rule:SteadyRule,windows:Corrected[][],maxGap:number,
  result:PhaseResult,notes:Note[]){
  const segments:SteadySegment[]=[];
  const exclusions:SteadyExclusion[]=[];
  let cursor=phase.from;
  let run:Corrected[]=[];
  let eligible=false;
  let confirmedAt:number|null=null;
  let brokeAfterConfirmation=false;
  let firstBreak:Source|null=null;
  let witness:Source|null=null;
  // 尚未确认的候选按原因分段记账；一旦该候选后来满足条件，片段作废并改为计量。
  let fragments:SteadyExclusion[]=[];
  let fragmentStart=cursor;
  let fragmentCode:string|null=null;

  function pushExclusion(to:number,code:string,source:Source){
    if(to>cursor){
      exclusions.push(exclusion(cursor,to,code,source));
      cursor=to;
    }
  }

  function qualify(point:Corrected){
    // run 中的点都已落入温度带（越界点在进入候选前即被断开），因此只需
    // 回顾整个候选窗口的持续时间和功率波动。
    if(point.tick-run[0].tick<rule.holdMs) return "steady_pending";
    if(spread(run,0,run.length)>rule.spreadMw) return "steady_power";
    return null;
  }

  function tag(point:Corrected,source:Source){
    const code=qualify(point);
    if(fragmentCode===null){
      fragmentCode=code;
      fragmentStart=run[0].tick;
    }else if(code!==fragmentCode){
      if(point.tick>fragmentStart) fragments.push(exclusion(fragmentStart,point.tick,fragmentCode,source));
      fragmentStart=point.tick;
      fragmentCode=code;
    }
  }

  function discardFragments(){
    fragments=[];
    fragmentCode=null;
  }

  function commitFragments(until:number,source:Source){
    if(fragmentCode!==null){
      if(until>fragmentStart) fragments.push(exclusion(fragmentStart,until,fragmentCode,source));
      for(const item of fragments) exclusions.push(item);
      if(fragments.length) cursor=until;
    }
    discardFragments();
  }

  function closeSegment(){
    const start=run[0];
    const end=run.at(-1)!;
    if(start.tick>cursor) pushExclusion(start.tick,"steady_pending",start.source);
    const segment:SteadySegment={from:start.tick,to:end.tick,confirmedAt:confirmedAt!,
      source:start.source,covered:0,mwms:0};
    for(let i=1;i<run.length;i++){
      const lhs=run[i-1];
      const rhs=run[i];
      const from=Math.max(lhs.tick,phase.from);
      const to=Math.min(rhs.tick,phase.to);
      if(to<=from) continue;
      const intervalMwms=lhs.mw*(to-from);
      segment.covered+=to-from;
      segment.mwms+=intervalMwms;
      const slice:Slice={from,to,mw:lhs.mw,mc:lhs.mc,intervalMwms,source:lhs.source};
      result.covered+=to-from;
      result.mwms+=intervalMwms;
      result.intervals.push(slice);
    }
    segments.push(segment);
    cursor=Math.max(cursor,segment.to);
    run=[];
    eligible=false;
    confirmedAt=null;
  }

  function breakRun(code:string,source:Source,until:number){
    if(!run.length) return;
    const last=run.at(-1)!;
    if(eligible){
      closeSegment();
      discardFragments();
      // 已经确认的稳态被打断，重取的时段不能与之前拼成连续有效期，转待复核；
      // 确认之前的断开只保留为可核查的排除原因，不阻止后来的稳态出报告。
      brokeAfterConfirmation=true;
      if(!firstBreak) firstBreak=source;
    }else{
      // 触发断开的事件本身决定未确认候选最后一段的排除原因；
      // 候选起点到事件之间的待确认时段仍按可核查的待确认原因保留。
      const start=run[0].tick;
      if(last.tick>start) pushExclusion(last.tick,"steady_pending",last.source);
      discardFragments();
      cursor=Math.max(cursor,last.tick);
    }
    pushExclusion(until,code,source);
    run=[];
    eligible=false;
    confirmedAt=null;
  }

  // 窗口本身是按无效读数切开的。跨窗口相邻的有效读数之间可能隔着故障点，
  // 此时要用原始刻度差判断是否超过最大采样间隔，而不是只看有效点的相邻关系。
  const gapTicks=new Map<number,Source>();
  for(let w=1;w<windows.length;w++){
    const before=windows[w-1].at(-1);
    const after=windows[w][0];
    if(before&&after&&after.tick-before.tick>maxGap) gapTicks.set(after.tick,after.source);
  }

  windows.forEach((points,windowIndex)=>{
    // 两个窗口之间隔着无效读数：尚未确认的候选在此隔开，两侧不能相连。
    if(windowIndex>0&&points.length&&points[0].tick<=phase.to&&points[0].tick>=phase.from){
      const boundary=points[0];
      const gapSource=gapTicks.get(boundary.tick);
      const code=gapSource?"steady_gap":"steady_blocked";
      if(run.length){
        breakRun(code,boundary.source,boundary.tick);
      }else if(cursor<boundary.tick){
        pushExclusion(boundary.tick,code,boundary.source);
      }
    }
    for(const point of points){
      if(point.tick<phase.from) continue;
      if(point.tick>phase.to) break;
      witness=point.source;
      if(run.length&&point.tick-run.at(-1)!.tick>maxGap){
        // 缺口之后是一个全新的候选，之前的确认不能延续过来。
        breakRun("steady_gap",point.source,point.tick);
      }
      if(!inBand(point,phase)){
        // 越界读数本身不进入新候选；它占据的刻度按温度原因排除。
        if(run.length) breakRun("steady_temperature",point.source,point.tick);
        else pushExclusion(point.tick,"steady_temperature",point.source);
        continue;
      }
      run.push(point);
      if(eligible) continue;
      const code=qualify(point);
      if(code===null){
        discardFragments();
        eligible=true;
        confirmedAt=point.tick;
      }else{
        tag(point,point.source);
      }
    }
    if(run.length&&eligible) closeSegment();
  });

  if(run.length&&!eligible){
    commitFragments(phase.to,witness!);
  }else if(cursor<phase.to){
    const source=witness??segments.at(-1)?.source??
      windows.find(points=>points.length)?.[0]?.source;
    if(source) pushExclusion(phase.to,"steady_pending",source);
  }

  if(!segments.length){
    notes.push({code:"steady_unconfirmed",at:0,tick:phase.from,
      message:"本阶段到结束都没有取得满足持续时间和波动要求的稳态"});
  }else if(brokeAfterConfirmation||segments.at(-1)!.to<phase.to){
    const source=firstBreak??segments.at(-1)!.source;
    notes.push({code:"steady_interrupted",at:source.from,tick:segments.at(-1)!.from,
      message:"稳态在越界或缺口后断开，重取的时段与此前有效时段不能合并为连续有效期"});
  }

  result.steady={holdMs:rule.holdMs,spreadMw:rule.spreadMw,segments,exclusions};
}
