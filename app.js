'use strict';
const $ = id => document.getElementById(id);
const fmt = n => n.toLocaleString('zh-CN',{maximumFractionDigits:1});
const zone = i => String.fromCharCode(65+Math.floor(i/12))+(i%12+1);
const riskNames = {high:'高风险',medium:'中风险',low:'低风险',unknown:'待补测'};
const levels = ['<15%','15–20%','20–25%','25–30%','≥30%','待补测'];
const colors = ['#e09c62','#f0cf87','#d3df9a','#80c6aa','#409a9b','#e3e8e6'];
const defaults = {width:60,height:40,target:25,depth:200,efficiency:0.8,rain:0};
const demo = [13,15,17,21,24,26,28,26,23,19,16,15,18,19,22,26,28,30,32,29,27,25,23,21]
  .map((moisture,i) => ({
    id:'D'+String(i+1).padStart(2,'0'),time:new Date(Date.UTC(2026,11,13,1,i*2)).toISOString(),
    x:5+10*(Math.floor(i/6)%2 ? 5-i%6 : i%6),y:5+10*Math.floor(i/6),moisture
  }));
let survey='', config={...defaults}, points=[], result, selected=0, riskView=false;
const configs = new Map();
async function api(path,body) {
  const response = await fetch('/api/'+path,body ? {
    method:'POST',headers:{'Content-Type':'application/json'},body:JSON.stringify(body)
  } : {});
  const data = await response.json();
  if(!response.ok) throw Error(data.error);
  return data;
}
function draw(){
  const palette = riskView ? ['#df9066','#efd58b','#8bcaa5','#e3e8e6'] : colors;
  const labels = riskView ? Object.values(riskNames) : levels;
  $('legend').innerHTML = labels.map((s,i)=>'<span><i style="background:'+palette[i]+'"></i>'+s+'</span>').join('');
  $('water').setAttribute('aria-pressed',!riskView);
  $('risk').setAttribute('aria-pressed',riskView);
  const cells = result.cells.map((cell,i)=>{
    const index = riskView ? labels.indexOf(riskNames[cell.risk]) :
      cell.moisture===null ? 5 : [15,20,25,30,Infinity].findIndex(t=>cell.moisture<t);
    return '<rect x="'+(i%12*60+1)+'" y="'+(Math.floor(i/12)*60+1)+'" width="58" height="58" rx="4" fill="'+palette[index]+'"/>';
  });
  const coords = points.map(p=>[720*p.x/config.width,480*p.y/config.height]);
  if($('route').checked && coords.length){
    cells.push('<polyline points="'+coords.join(' ')+'" stroke="#154337" stroke-width="2.5" stroke-dasharray="6 5" fill="none"/>');
    coords.forEach(([x,y],i)=>cells.push('<circle cx="'+x+'" cy="'+y+'" r="7" fill="#123d33" stroke="white" stroke-width="3"><title>第 '+(i+1)+' 点 · '+points[i].moisture+'%</title></circle>'));
  }
  const c = result.cells[selected];
  cells.push('<rect x="'+(selected%12*60+3)+'" y="'+(Math.floor(selected/12)*60+3)+'" width="54" height="54" rx="5" stroke="#103b30" stroke-width="4" fill="none"/>');
  $('map').innerHTML = cells.join('');
  $('detail').textContent = zone(selected)+' · 中心 ('+fmt(c.x)+', '+fmt(c.y)+') m　'+riskNames[c.risk]+
    (c.mm===null ? ' · 附近数据不足，暂不估算' : '　估计 '+fmt(c.moisture)+'%　建议 '+fmt(c.mm)+' mm / '+fmt(c.liters)+' L');
}
function render(){
  $('title').textContent = survey || '试验田 01';
  $('mode').textContent = survey ? '本机任务 · 采样数据' : '演示模式 · 模拟数据';
  $('add').disabled = !survey;
  $('size').textContent = config.width+' × '+config.height+' m · 左上为原点';
  const ranked = result.cells.map((c,i)=>({...c,i})).filter(c=>c.mm>0).sort((a,b)=>b.mm-a.mm);
  const missing = result.cells.filter(c=>c.mm===null).length;
  const avg = points.reduce((s,p)=>s+p.moisture,0)/points.length;
  $('stats').innerHTML = [['采样记录',points.length,'条'],['平均体积含水率',points.length?fmt(avg):'—','%'],
    ['估算覆盖率',fmt(result.coverage*100),'%'],['高风险分区',result.cells.filter(c=>c.risk==='high').length,'/ 96']]
    .map(([label,n,u])=>'<div>'+label+'<strong>'+n+'<em>'+u+'</em></strong></div>').join('');
  $('advice').innerHTML = '已覆盖区域建议用水<strong>'+(result.coverage?fmt(result.liters):'—')+'<em>L</em></strong><p>'+
    '目标 '+config.target+'% · 有效降雨 '+config.rain+' mm<br>'+ranked.length+' 个分区建议补水，'+missing+' 个待补测。</p>';
  $('mae').textContent = '逐位置留一验证 · '+(result.mae===null?'可验证点不足':'平均绝对误差 '+fmt(result.mae)+' 个百分点（'+result.mae_count+' / '+result.sites+' 个位置）');
  $('rank').replaceChildren();
  if(!ranked.length) $('rank').textContent = missing?'请先补充采样。':'当前参数下无需补水。';
  ranked.slice(0,5).forEach(c=>{
    const button=document.createElement('button');
    button.innerHTML='<b>'+zone(c.i)+'</b><span>'+fmt(c.moisture)+'%</span><span>'+fmt(c.mm)+' mm ↗</span>';
    button.onclick=()=>{selected=c.i;draw();$('map').scrollIntoView({block:'nearest'});};
    $('rank').append(button);
  });
  $('rows').replaceChildren();
  points.forEach((p,i)=>{
    const row=$('rows').insertRow();
    for(const v of [i+1,p.id,new Date(p.time).toLocaleString(),p.x+', '+p.y,p.moisture+'%',p.modules?JSON.stringify(p.modules):'—'])
      row.insertCell().textContent=v;
  });
  selected=ranked[0]?.i ?? 0;
  draw();
}
async function load(name=survey, cfg=config){
  const next=name ? (await api('points?survey='+encodeURIComponent(name))).points : demo;
  const data=next.length ? await api('analyze',{points:next,config:cfg}) : {
    cells:Array.from({length:96},(_,i)=>({x:(i%12+.5)*cfg.width/12,y:(Math.floor(i/12)+.5)*cfg.height/8,
      moisture:null,risk:'unknown',mm:null,liters:null})),coverage:0,mae:null,liters:0
  };
  survey=name;config=cfg;configs.set(name,cfg);points=next;result=data;
  $('error').hidden=true;
  render();
}
function refresh(){
  $('refresh').disabled=$('source').disabled=$('settings').disabled=$('add').disabled=true;
  load().catch(e=>{
    $('error').hidden=false;
    $('error').textContent='未更新，当前显示上次结果。'+e.message+'。请检查服务及地块尺寸。';
  }).finally(()=>{
    $('refresh').disabled=$('source').disabled=$('settings').disabled=false;
    $('add').disabled=!survey;
  });
}
$('refresh').onclick=refresh;
$('water').onclick=()=>{riskView=false;if(result)draw();};
$('risk').onclick=()=>{riskView=true;if(result)draw();};
$('route').onchange=()=>{if(result)draw();};
$('map').onclick=e=>{
  if(!result)return;
  const p=new DOMPoint(e.clientX,e.clientY).matrixTransform($('map').getScreenCTM().inverse());
  if(p.x>=0 && p.y>=0 && p.x<720 && p.y<480){
    selected=Math.floor(p.y/60)*12+Math.floor(p.x/60);draw();
  }
};
$('export').onclick=()=>{
  if(!result)return;
  const lines=result.cells.map((c,i)=>[zone(i),c.x,c.y,c.moisture,riskNames[c.risk],c.mm,c.liters,
    config.width,config.height,config.target,config.depth,config.efficiency,config.rain].join(','));
  lines.unshift('分区,X_m,Y_m,估计含水率_%,风险,建议_mm,建议_L,宽_m,高_m,目标_%,根深_mm,效率,降雨_mm');
  const a=document.createElement('a');
  a.href=URL.createObjectURL(new Blob(['\uFEFF'+lines.join('\r\n')],{type:'text/csv;charset=utf-8'}));
  a.download=(survey||'模拟数据')+'-分区建议.csv';a.click();
  setTimeout(()=>URL.revokeObjectURL(a.href),1000);
};
function dialog(title,help,fields,action){
  $('caption').textContent=title;
  $('message').textContent='';
  $('fields').replaceChildren();
  const note=document.createElement('p');
  note.textContent=help;$('fields').append(note);
  for(const [key,label,value,min,max] of fields){
    const line=document.createElement('label'), input=document.createElement('input');
    line.textContent=label;input.name=key;input.value=value;
    if(min!==undefined){
      input.type='number';input.step='any';input.min=min;input.max=max;
    }else input.maxLength=64;
    input.required=key!=='survey';
    line.append(input);$('fields').append(line);
  }
  $('form').onsubmit=async e=>{
    e.preventDefault();
    const values={};
    for(const el of $('form').elements)if(el.name)values[el.name]=el.type==='number'?el.valueAsNumber:el.value.trim();
    $('submit').disabled=$('close').disabled=true;
    try{await action(values);$('modal').close();}
    catch(error){$('message').textContent=error.message;}
    finally{$('submit').disabled=$('close').disabled=false;}
  };
  $('modal').showModal();
}
$('modal').oncancel=e=>{if($('submit').disabled)e.preventDefault();};
$('close').onclick=()=>$('modal').close();
const dimensions=cfg=>[['width','地块宽度 (m)',cfg.width,0.01,10000],['height','地块高度 (m)',cfg.height,0.01,10000]];
$('source').onclick=()=>dialog('切换巡田任务','输入任务名读取本机记录，新名称可用于首次采样。留空返回模拟数据。切换后请核对决策参数。',
  [['survey','任务名',survey],...dimensions(config)],({survey:name,width,height})=>
    load(name,name?{...(configs.get(name)||defaults),width,height}:defaults));
$('settings').onclick=()=>dialog('决策参数','初始值仅供演示，请依据土壤和作物标定。参数在当前页面内生效，刷新网页会重置。',
  [...dimensions(config),['target','目标含水率 (%)',config.target,0.01,100],['depth','根层深度 (mm)',config.depth,1,5000],
   ['efficiency','灌溉效率 (%)',config.efficiency*100,0.01,100],['rain','有效降雨 (mm)',config.rain,0,5000]],
  v=>load(survey,{...v,efficiency:v.efficiency/100}));
$('add').onclick=()=>dialog('录入采样','按当前时间保存到本机。坐标从地块左上角向右、向下递增。',
  [['id','采样编号','P'+Date.now()],['x','X (m)','',0,config.width],['y','Y (m)','',0,config.height],
   ['moisture','体积含水率 (%)','',0,100]],async v=>{
    await api('points',{survey,points:[{...v,time:new Date().toISOString()}]});
    try{await load();}catch(e){$('modal').close();$('error').hidden=false;$('error').textContent='已保存，请核对地块尺寸并刷新。'+e.message;}
  });
refresh();
