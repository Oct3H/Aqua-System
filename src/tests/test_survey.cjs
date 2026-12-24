'use strict';
const test=require('node:test');
const assert=require('node:assert/strict');
const vm=require('node:vm');
const fs=require('node:fs');
const lab={};
vm.runInNewContext(fs.readFileSync(require.resolve('../survey.js'),'utf8'),lab);
const p=(id,time,extra={})=>({id,time,moisture:20,x:5,y:5,modules:extra});

test('补传按带时区的采样时间回放，同时间不丢点，不改变原数组',()=>{
  const late=p('B','2026-05-11T01:01:00Z');
  const first=p('A','2026-05-11T09:00:00+08:00');
  const input=[late,first,{...first,id:'C'}];
  const {samples,times}=lab.surveyTimeline(input);
  assert.deepEqual([...samples].map(s=>s.id),['A','C','B']);
  assert.deepEqual([...times],[0,0,60000]);
  assert.equal(input[0].id,'B');
  assert.equal(lab.atSurveyTime(times,59999),1);
  assert.equal(lab.atSurveyTime(times,60000),2);
  assert.equal(lab.atSurveyTime([0],0),0);
});

test('共同区域按 B 减 A 统计百分点、高风险格和水量，缺失不填零',()=>{
  const wet={moisture:26,liters:0,risk:'low'},dry={moisture:15,liters:201,risk:'high'};
  const unknown={moisture:null,liters:null,risk:'unknown'};
  const diff=lab.surveyDelta([dry,wet,unknown,dry],[wet,{...wet,moisture:25},dry,unknown],[1,1,1,1]);
  assert.deepEqual([...diff.values],[11,-1,null,null]);
  assert.equal(diff.count,2);
  assert.equal(diff.average,5);
  assert.equal(diff.before.high,1);
  assert.equal(diff.after.high,0);
  assert.equal(diff.before.liters,201);
  assert.equal(diff.after.liters,0);
});
test('田外与无公共数据时不杜撰变化',()=>{
  const known={moisture:0,liters:5,risk:'high'},gap={moisture:null,liters:null};
  const delta=lab.surveyDelta([known,gap],[known,known],[0,1]);
  assert.equal(delta.count,0);
  assert.equal(delta.average,null);
  assert.equal(lab.surveyDelta([known],[known],[1]).average,0);
});
test('拒绝混合来源、探深、标定或田地，元数据不全时提示核对',()=>{
  const a={simulated:false,field_id:'east',calibration_id:'V1',depth_mm:150};
  for(const extra of [{simulated:true},{field_id:'other'},{depth_mm:100},{calibration_id:'V2'}]){
    assert.throws(()=>lab.checkPair(a,{...a,...extra}));
  }
  assert.equal(lab.checkPair(a,{...a}),false);
  assert.equal(lab.checkPair(a,{...a,depth_mm:null}),true);
});
