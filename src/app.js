'use strict';
const $ = id => document.getElementById(id);
const fmt = n => n.toLocaleString('zh-CN',{maximumFractionDigits:1});
const zone = i => String.fromCharCode(65+Math.floor(i/12))+(i%12+1);
const riskNames = {high:'高风险',medium:'中风险',low:'低风险',unknown:'待补测'};
const {defaults,demo}=JSON.parse($('demoData').textContent);
const rehearsal=new URLSearchParams(location.search).get('demo')==='1';
// 演示数据随页面释放，不触碰浏览器里的地块、参数或任务。
const demoStore=new Map();
function getStored(key){
  return rehearsal?(demoStore.get(key)??null):localStorage.getItem(key);
}
function setStored(key,value){
  if(rehearsal)demoStore.set(key,value);
  else localStorage.setItem(key,value);
}
const offline = location.protocol==='file:';
const icon = name => `<svg aria-hidden="true"><use href="#i-${name}"/></svg>`;
const dateTime = p => new Date(p.time).toLocaleString('sv-SE',{year:'numeric',month:'2-digit',day:'2-digit',hour:'2-digit',minute:'2-digit'});
const levels = ['<15%','15–20%','20–25%','25–30%','≥30%','待补测'];
const colors = ['#d7784f','#efae70','#f2dc95','#88bc9f','#307f7e','#eef0eb'];
const moistureBin = value=>[15,20,25,30,Infinity].findIndex(limit=>value<limit);
const riskColors = ['#dd7048','#f6ce7d','#59a692','#eef0eb'];
let survey='', config={...defaults}, points=[], result, selected=0, sample=3, layer='terrain';
// 参数以田地为单位保存。尚未绑定田地的独立批次各自保存。
function configKey(name,field){
  return 'aqua.analysis.v1.'+(field?'field:'+field.id:name?'survey:'+name:'field:demo');
}
function savedConfig(name,field){
  if(offline)return defaults;
  try{
    const cfg=JSON.parse(getStored(configKey(name,field)));
    if(cfg && Object.keys(defaults).every(k=>Number.isFinite(cfg[k])) &&
      cfg.target>0 && cfg.target<=100 && cfg.depth>=1 && cfg.depth<=5000 &&
      cfg.efficiency>0 && cfg.efficiency<=1 && cfg.rain>=0 && cfg.rain<=5000 &&
      [cfg.width,cfg.height].every(n=>n>=.01 && n<=10000))return cfg;
  }catch{}
  return defaults;
}
const simulated = p=>p.modules?.simulated===true;
let missionReview=null;
const trial = ()=>!missionReview && !!activeField && !survey && points.length>0;
const readOnly = ()=>offline || !survey || points.some(simulated);
const cropNames=['橡皮','小麦','水稻','玉米','叶菜','裸土'];
const demoSpan=10; // 预设地形公式使用的最大参考边长，单位米。
const demoLayout={name:'试验田 01',width:60,height:40,stops:[],
  tiles:Array.from({length:96},(_,i)=>[1,1,1,2,2,3,3,3,2,2,4,4][i%12])};
const storageKey='aqua.fields.v1';
const boundaryEdges=new WeakMap();
let lastStored=null,storageError='';
let book=readBook(),activeField=null;
let projection=null,threeD=true,cover=true;
const view={yaw:.32,pitch:.49};

function currentPlot(){
  if(activeField)return activeField;
  if(survey)return {id:'batch:'+survey,name:survey,width:config.width,height:config.height,
    tiles:Array(96).fill(5),stops:[]};
  return {...demoLayout,id:'demo',elevation:book.demoElevation};
}

function readBook(){
  try{
    const stored=getStored(storageKey);
    if(stored){
      const saved=JSON.parse(stored);
      if(!saved.fields.every(f=>typeof f.id==='string' && typeof f.name==='string' && typeof f.survey==='string'
        && [f.width,f.height].every(n=>Number.isFinite(n) && n>=.01 && n<=10000)
        && f.tiles.length===96 && f.tiles.some(Boolean) && f.tiles.every(t=>Number.isInteger(t) && !!cropNames[t])
        && (!f.blocked || f.blocked.every(i=>Number.isInteger(i) && f.tiles[i]))
        && (!f.boundary || f.boundary.rings.every(r=>r.every(p=>p.length===2 && p.every(Number.isFinite))))
        && f.stops.every(i=>Number.isInteger(i) && f.tiles[i]) && plan(f)))throw Error();
      // 首次读取旧版田地时沿用原编号，此后编号跟随田地保存。
      saved.fields.forEach((f,i)=>{f.serial??=i+2;});
      lastStored=stored;
      return saved;
    }
  }catch{
    storageError='无法读取已保存的地块。请检查浏览器存储权限和本地数据。';
  }
  // 预置一块 L 形田用来试拼和规划，不写入任何采样记录。
  return {active:null,fields:[{id:'garden',serial:2,name:'东区菜田',width:60,height:40,survey:'',
    tiles:Array.from({length:96},(_,i)=>i<36 && i%12>=7 ? 0 : i%12<3?1:i%12<7?2:i%12<10?3:4),
    stops:[13,17,77,82,46]}]};
}

function checkBook(){
  if(storageError)throw Error(storageError);
  let stored;
  try{stored=getStored(storageKey);}
  catch{throw Error('无法读取地块。请允许浏览器使用本地存储。');}
  if(stored!==lastStored)throw Error('地块列表已在其他页面更新，请刷新后再试，以免覆盖。');
}
function remember(field,demoElevation=book.demoElevation){
  checkBook();
  const next=book.fields.slice();
  if(field){
    const n=next.findIndex(f=>f.id===field.id);
    if(n<0)next.push(field);
    else next[n]=field;
  }
  const updated={active:field?.id??null,fields:next,demoElevation};
  const stored=JSON.stringify(updated);
  try{setStored(storageKey,stored);}
  catch{throw Error('地块未保存。请允许本地存储或检查浏览器剩余空间。');}
  lastStored=stored;
  book=updated;
}

function inside(field,p){
  if(field.boundary && !field.boundary.rings.every((ring,k)=>
    k?ringSide(ring,[p.x,p.y])<0:ringSide(ring,[p.x,p.y])>=0))return false;
  // 边界点只需与一个有效格相邻，含画布右边和下边。
  const u=p.x/field.width*12,v=p.y/field.height*8;
  for(const x of [Math.floor(u),Math.ceil(u)-1]){
    for(const y of [Math.floor(v),Math.ceil(v)-1]){
      if(x>=0 && x<12 && y>=0 && y<8 && field.tiles[y*12+x])return true;
    }
  }
  return false;
}

function fieldArea(f){
  return f.tiles.filter(Boolean).length*f.width*f.height/96;
}

// 保留原分区编号。田外格不参与覆盖率、用水量、排名、导出或模型解读。
function trimResult(data,f){
  data.cells=data.cells.map((c,i)=>f.tiles[i]?c:{risk:'outside',x:c.x,y:c.y});
  const valid=data.cells.filter(c=>c.liters!=null);
  data.liters=valid.reduce((sum,c)=>sum+c.liters,0);
  data.coverage=valid.length/f.tiles.filter(Boolean).length;
}

async function api(path,body) {
  if(rehearsal && path!=='analyze')throw Error('演示模式只使用本机数值分析。');
  const response = await fetch('/api/'+path,body ? {
    method:'POST',headers:{'Content-Type':'application/json'},body:JSON.stringify(body)
  } : {});
  const data = await response.json();
  if(!response.ok) throw Error(data.error);
  return data;
}

// 数值估算和文字解读分开执行。模型只能接收本机服务整理后的摘要。
const engine = {
  analyze: payload => api('analyze',payload),
  explain: payload => api('explain',payload)
};

const pages=['overview','missions','analysis','records','reports'];
function showPage(id){
  for(const page of pages){
    $(page).hidden=page!==id;
    $(page+'Tab').setAttribute('aria-pressed',page===id);
  }
  document.body.classList.remove('expanded');
  $('expand').setAttribute('aria-pressed','false');
  $('overviewTab').parentElement.style.setProperty('--active',pages.indexOf(id));
  $('reviewBar').hidden=!missionReview || id==='missions';
  if(id==='missions')missionsView.enter();
  else missionsView.pause();
  window.scrollTo(0,0);
}
for(const id of pages) $(id+'Tab').onclick=()=>showPage(id);
const quietMotion=matchMedia('(prefers-reduced-motion: reduce)');
// 捕获真实点击。设置页会转发 .click()，此时保留用户看到的那一行。
let sheetOrigin;
document.addEventListener('click',e=>{
  if(!e.isTrusted || quietMotion.matches)return;
  sheetOrigin=e.target.closest('button')?.getBoundingClientRect();
  setTimeout(()=>{sheetOrigin=null;},0);
},true);
function present(sheet){
  const source=sheetOrigin;
  sheetOrigin=null;
  sheet.showModal();
  if(quietMotion.matches)return;
  // 田地列表在 showModal 后定位。等布局完成，再把初始玻璃轮廓对齐到触发按钮。
  queueMicrotask(()=>{
    if(!sheet.open)return;
    const w=sheet.offsetWidth,h=sheet.offsetHeight;
    const dx=source?source.left+(source.width-w)/2-sheet.offsetLeft:0;
    const dy=source?source.top+(source.height-h)/2-sheet.offsetTop:0;
    const scale=source?.width && source.height?[source.width/w,source.height/h]:[.88,.82];
    sheet.style.setProperty('--fold',`translate(${dx}px,${dy}px) scale(${scale})`);
    for(const part of sheet.children){
      if(!part.hidden)part.animate([{opacity:0},{opacity:1}],{delay:55,duration:195,easing:'ease-out',fill:'backwards'});
    }
  });
}

// 拖动只移动玻璃滑块，松手时再走原按钮的切换逻辑，避免逐页触发任务。
const slideBars='header nav.segment,.layers.segment';
for(const bar of document.querySelectorAll(slideBars)){
  const buttons=[...bar.querySelectorAll('button')];
  let drag,ignoreClick=false;
  bar.addEventListener('pointerdown',e=>{
    if(!e.isPrimary || e.button!==0 || drag)return;
    ignoreClick=false;
    const button=e.target.closest('button');
    drag={id:e.pointerId,x:e.clientX,y:e.clientY,button};
    (button || bar).setPointerCapture(e.pointerId);
  });
  function slide(e){
    if(drag?.id!==e.pointerId)return;
    const dx=e.clientX-drag.x,dy=e.clientY-drag.y;
    if(drag.position===undefined){
      if(Math.max(Math.abs(dx),Math.abs(dy))<5)return;
      ignoreClick=true;
      if(Math.abs(dy)>=Math.abs(dx)){drag=null;return;}
      const first=buttons[0].getBoundingClientRect();
      const last=buttons.at(-1).getBoundingClientRect();
      const start=first.left+first.width/2;
      drag.step=(last.left+last.width/2-start)/(buttons.length-1);
      // 抓住选中项的边缘时，保留手指和滑块中心的距离。
      drag.origin=drag.button?.getAttribute('aria-pressed')==='true'
        ? buttons.indexOf(drag.button) : (drag.x-start)/drag.step;
      bar.classList.add('sliding');
    }
    drag.position=Math.max(0,Math.min(buttons.length-1,drag.origin+dx/drag.step));
    bar.style.setProperty('--slide',drag.position);
  }
  function finish(e){
    if(e.type==='pointerup')slide(e);
    if(drag?.id!==e.pointerId)return;
    const {position}=drag;
    drag=null;
    if(position===undefined)return;
    bar.classList.remove('sliding');
    bar.style.removeProperty('--slide');
    if(e.type!=='pointerup')return;
    const target=buttons[Math.round(position)];
    if(target.disabled)return;
    target.focus({preventScroll:true});
    if(target.getAttribute('aria-pressed')!=='true')target.click();
  }
  bar.addEventListener('pointermove',slide);
  for(const type of ['pointerup','pointercancel','lostpointercapture'])bar.addEventListener(type,finish);
  // 捕获指针的起始按钮还会收到一次原生点击，保留键盘和程序触发的点击。
  bar.addEventListener('click',e=>{
    if(ignoreClick && e.detail>0){e.preventDefault();e.stopPropagation();}
  },true);
}

// 用局部高光和一次有阻尼的按压回弹表示触感，快速连按时替换上一次回弹。
for(const bar of document.querySelectorAll('.segment,.toolset,#switchField,header .actions button,.solid,.round.glass,#roverMode,.flight-tools .glass,.page-title .glass')){
  let press;
  bar.onpointermove=e=>{
    if(quietMotion.matches || e.pointerType==='touch')return;
    const x=e.clientX-bar.getBoundingClientRect().left;
    bar.style.setProperty('--light',x+'px');
  };
  bar.addEventListener('pointerdown',e=>{
    if(quietMotion.matches || e.button!==0 || bar.disabled || bar.matches(slideBars))return;
    press?.cancel();
    press=bar.animate([{scale:'1'},{scale:'.967 .918',offset:.19},{scale:'1.016 1.043',offset:.49},
      {scale:'.998 .99',offset:.77},{scale:'1'}],{duration:455,easing:'ease-out'});
  });
}
function revealField(){
  if(quietMotion.matches)return;
  const surface=$('missions').hidden?$('plot'):$('ride').parentElement;
  surface.animate([{opacity:.4,scale:'.965',filter:'blur(4px)'},{opacity:1,scale:'1',filter:'blur(0)'}],
    {duration:510,easing:'cubic-bezier(.18,.83,.24,1)'});
}

function position(label,[x,y]){
  label.style.left=x/1672*100+'%';
  label.style.top=y/941*100+'%';
  // 边缘标签可以横向平移，指示线始终留在原坐标上。
  const rect=$('plot').getBoundingClientRect();
  const anchor=rect.left+rect.width*x/1672;
  const pad=label.offsetWidth/2+8;
  const dx=$('viewport').scrollWidth>$('viewport').clientWidth && document.body.classList.contains('expanded') ?
    0 : Math.max(pad-anchor,Math.min(0,innerWidth-pad-anchor));
  label.style.setProperty('--shift',dx+'px');
  // 只缩短或翻转引线，圆点始终留在投影坐标。顶部给工具和标题留出净空。
  const pointY=rect.top+rect.height*y/941;
  let ceiling=document.querySelector('.stage').getBoundingClientRect().top;
  for(const item of document.querySelectorAll('.stage .heading,.map-tools')){
    const box=item.getBoundingClientRect();
    if(box.width && anchor+dx+pad>box.left && anchor+dx-pad<box.right)ceiling=Math.max(ceiling,box.bottom);
  }
  const room=pointY-ceiling-label.offsetHeight-12;
  label.classList.toggle('below',room<16);
  label.style.setProperty('--room',(room<16?Math.max(24,ceiling-pointY+12):room)+'px');
}
function placeLabels(){
  const pin=$('pin'),rover=$('rover');
  if(pin.hidden || !$('plot').offsetWidth)return;
  position(pin,fieldPos(points[sample]));
  rover.hidden=!!survey || !!missionReview || layer!=='terrain' || sample===points.length-1;
  if(rover.hidden)return;
  position(rover,fieldPos(points.at(-1)));
  const a=pin.getBoundingClientRect(),b=rover.getBoundingClientRect();
  rover.hidden=a.left<b.right+10 && a.right>b.left-10 && a.top<b.bottom+10 && a.bottom>b.top-10;
}
const labelObserver=new ResizeObserver(placeLabels);
for(const item of document.querySelectorAll('#plot,.stage,.map-tools,.stage .heading'))labelObserver.observe(item);
$('viewport').addEventListener('scroll',placeLabels,{passive:true});

// 四个田角在底图中的坐标。网格、路线和读数标记共用同一双线性投影。
function project(u,v){
  if(projection)return projection(u,v);
  const x=(1-v)*(438+1202*u)+v*(35+1320*u);
  const y=(1-v)*(228+115*u)+v*(520+198*u);
  return [x,y];
}
const cellPos = (x,y)=>project(x/12,y/8);
const fieldPos = p=>project(p.x/config.width,p.y/config.height);

function draw(){
  const model=layer==='terrain', risk=layer==='risk';
  const palette=risk ? riskColors : colors;
  const labels=risk ? Object.values(riskNames) : levels;
  const showRoute=$('route').checked && points.length;
  $('empty').hidden=!!activeField || !!points.length || !model;
  $('plot').classList.toggle('overlay',!model);
  $('posterNote').hidden=!model || !$('terrainCanvas').hidden;
  $('legend').hidden=model;
  $('legend').innerHTML=labels.map((s,i)=>`<span><i class="${risk?Object.keys(riskNames)[i]:''}" style="background-color:${palette[i]}"></i>${s}</span>`).join('');
  const cells=result.cells.map((cell,i)=>{
    if(cell.risk==='outside')return '';
    const x=i%12,y=Math.floor(i/12);
    const index=risk ? labels.indexOf(riskNames[cell.risk]) :
      moistureBin(cell.moisture);
    const corners=[cellPos(x,y),cellPos(x+1,y),cellPos(x+1,y+1),cellPos(x,y+1)];
    const fill=cell.moisture===null?'url(#stripes)':risk && index<2?'url(#risk'+index+')':palette[index];
    return `<polygon data-zone="${i}" points="${corners.join(' ')}" fill="${model?'transparent':fill}">
      <title>${zone(i)} · ${cell.moisture===null?'待补测':fmt(cell.moisture)+'% · '+riskNames[cell.risk]}</title></polygon>`;
  });
  const coords=points.map(fieldPos);
  let route=$('route').checked && activeField && !trial() && !missionReview ? plannedPath(activeField,project) : '';
  if(showRoute){
    const path=missionReview?.path || (trial()?plan(activeField).path:null);
    const line=path?path.map(i=>center(i,project)).join(' '):coords.join(' ');
    route+=`<polyline class="track shade" points="${line}"/><polyline class="track" points="${line}"/>`;
    route+=coords.map(([x,y],i)=>`<g data-point="${i}" transform="translate(${x} ${y})">
      <circle r="22" fill="transparent"/><circle class="dot" r="${model?8:6}"/>
      <title>第 ${i+1} 点 · ${fmt(points[i].moisture)}%</title></g>`).join('');
  }
  $('map').innerHTML=`<defs><pattern id="stripes" width="14" height="14" patternUnits="userSpaceOnUse">
    <rect width="14" height="14" fill="#eff3f1"/><path d="M0 14 14 0" stroke="#999" stroke-width="2"/></pattern>
    <pattern id="risk0" width="12" height="12" patternUnits="userSpaceOnUse">
      <rect width="12" height="12" fill="${riskColors[0]}"/><path d="M0 0 12 12" stroke="#873b22" stroke-opacity=".65" stroke-width="2"/></pattern>
    <pattern id="risk1" width="12" height="12" patternUnits="userSpaceOnUse">
      <rect width="12" height="12" fill="${riskColors[1]}"/><circle cx="6" cy="6" r="1.8" fill="#965b25" opacity=".65"/></pattern></defs>
    <g class="zones">${cells.join('')}</g>${exclusions(activeField,project)}${exclusions({blocked:missionReview?.obstacles},project)}<g class="path">${route}</g>`;
  $('rover').hidden=$('pin').hidden=true;
  if(showRoute && model) markPoint(sample);
  if(!model)markZone(selected);
}

function markPoint(i){
  sample=i;
  const p=points[i];
  $('map').querySelector('.chosen')?.classList.remove('chosen');
  $('map').querySelector(`[data-point="${i}"]`)?.classList.add('chosen');
  const pin=$('pin');
  pin.hidden=false;
  pin.innerHTML=icon('drop')+'<span></span><strong>'+fmt(p.moisture)+'<small>%</small></strong>';
  pin.querySelector('span').textContent=p.id;
  placeLabels();
}

function markZone(i){
  selected=i;
  $('map').querySelector('.chosen')?.classList.remove('chosen');
  const cell=$('map').querySelector(`[data-zone="${i}"]`);
  cell.classList.add('chosen');
  cell.parentElement.append(cell);
}

function showDetail(kind,i){
  const panel=$('detail');
  const isPoint=kind==='point';
  const c=isPoint?points[i]:result.cells[i];
  panel.classList.toggle('left',c.x>config.width/2);
  if(isPoint)markPoint(i);
  else{
    markZone(i);
    $('pin').hidden=true;
    $('rover').hidden=true;
  }
  const rows=isPoint ?
    [['采样位置',fmt(c.x)+' / '+fmt(c.y)+' m'],['采样时间',dateTime(c)]] :
    [['分区中心',fmt(c.x)+' / '+fmt(c.y)+' m'],['最近测点',c.nearest==null?'—':fmt(c.nearest)+' m'],
     ['有效邻点',c.neighbors],['建议补水',c.mm===null?'—':fmt(c.mm)+' mm · '+waterVolume(c.liters)+' m³']];
  const reason=!isPoint && c.moisture===null ?
    (!points.length?'暂无采样记录，请先录入测点。':`搜索半径 ${fmt(result.radius)} m 内${c.neighbors?'只有 1 个测点':'没有测点'}。未命中格心时至少需要 2 个不同位置。`):'';
  panel.innerHTML=`<div class="bar"><b></b><button aria-label="关闭详情">${icon('close')}</button></div>
    <p>${isPoint?'采样读数':riskNames[c.risk]}${c.moisture===null?'':' · '+(isPoint?'':'估算 ')+fmt(c.moisture)+'%'}</p>
    <dl>${rows.map(([k,v])=>`<div><dt>${k}</dt><dd>${v}</dd></div>`).join('')}</dl>${reason?`<p>${reason}</p>`:''}`;
  panel.querySelector('b').textContent=isPoint?c.id:'分区 '+zone(i);
  if(!isPoint && activeField)panel.querySelector('b').textContent+=' · '+cropNames[activeField.tiles[i]];
  panel.querySelector('button').onclick=closeDetail;
  panel.hidden=false;
  $('pin').setAttribute('aria-expanded',isPoint);
}
function closeDetail(){
  $('detail').hidden=true;
  $('pin').setAttribute('aria-expanded','false');
  if(result)draw();
}
function setLayer(id,redraw=true){
  layer=id;
  const ids=['terrain','water','risk'];
  for(const key of ids)$(key).setAttribute('aria-pressed',key===layer);
  $('terrain').parentElement.style.setProperty('--active',ids.indexOf(id));
  if(redraw)closeDetail();
}
for(const id of ['terrain','water','risk']) $(id).onclick=()=>setLayer(id);
$('route').onchange=closeDetail;
$('pin').onclick=()=>$('detail').hidden?showDetail('point',sample):closeDetail();
$('rover').onclick=()=>showDetail('point',points.length-1);
$('map').onclick=e=>{
  if(suppressTap)return;
  const target=e.target.closest('[data-point],[data-zone]');
  if(!target)return;
  if(target.hasAttribute('data-point'))showDetail('point',Number(target.dataset.point));
  else showDetail('zone',Number(target.dataset.zone));
};
$('map').onkeydown=e=>{
  if(!result)return;
  const step={ArrowUp:-12,ArrowDown:12,ArrowLeft:-1,ArrowRight:1}[e.key];
  if(!step && e.key!=='Enter')return;
  e.preventDefault();
  if(layer==='terrain' && points.length && $('route').checked){
    showDetail('point',Math.max(0,Math.min(points.length-1,sample+Math.sign(step||0))));
  }else{
    let i=selected+(step||0);
    while(step && result.cells[i]?.risk==='outside')i+=step;
    if(result.cells[i])showDetail('zone',i);
  }
};
$('expand').onclick=()=>{
  const on=document.body.classList.toggle('expanded');
  $('expand').setAttribute('aria-pressed',on);
  $('expand').title=on?'还原田块':'放大田块';
  $('expand').setAttribute('aria-label',$('expand').title);
  $('expand').innerHTML=icon(on?'close':'expand');
  if(on)$('viewport').scrollLeft=($('viewport').scrollWidth-$('viewport').clientWidth)/2;
};
document.addEventListener('keydown',e=>{
  if(e.key!=='Escape' || document.querySelector('dialog[open]'))return;
  if(!$('detail').hidden)closeDetail();
  else if(document.body.classList.contains('expanded'))$('expand').click();
});

// 屏幕按立方米展示近似值，CSV 和接口仍使用未舍入的升数。
function waterVolume(liters){
  if(liters>0 && liters<100)return '＜0.1';
  return (liters/1000).toLocaleString('zh-CN',{minimumFractionDigits:1,maximumFractionDigits:1});
}
function validation(data,short=false){
  if(data.mae==null)return '留一验证点不足';
  const value=(data.mae>0 && data.mae<.1?'＜0.1':fmt(data.mae))+' 个百分点';
  if(short)return '留一误差 '+value;
  return '逐位置留一验证 · 平均绝对误差 '+value+'（可验证 '+data.mae_count+' / '+data.sites+' 个位置）';
}
function distribution(){
  if(!points.length)return '';
  const counts=levels.slice(0,-1).map(()=>0);
  for(const p of points)counts[moistureBin(p.moisture)]++;
  const max=Math.max(...counts);
  const label=counts.map((count,i)=>levels[i]+' 有 '+count+' 条').join('，');
  const bars=counts.map((count,i)=>{
    const h=38*count/max;
    return `<rect x="${i*22}" y="${40-h}" width="17" height="${h}" rx="3" fill="${colors[i]}"/>`;
  });
  return `<svg class="trend distribution" viewBox="0 0 105 42" role="img"><title>含水率分布，${label}</title>${bars.join('')}</svg>`;
}
function renderStats(ranked){
  const jump=`<span class="jump round">${icon('arrow')}</span>`;
  if(activeField && !points.length){
    const {tiles,stops}=activeField, route=plan(activeField);
    const miniature=tiles.map(t=>`<i data-tile="${t}"></i>`).join('');
    const path=route.path.map(i=>[i%12,Math.floor(i/12)]).join(' ');
    const trace=path?`<svg class="trend" viewBox="-1 -1 13 9" aria-hidden="true">
      <polyline points="${path}" fill="none" stroke="#c46a36" stroke-width=".25" stroke-linejoin="round"/>
      ${stops.map(i=>`<circle cx="${i%12}" cy="${Math.floor(i/12)}" r=".43" fill="#195144"/>`).join('')}</svg>`:'';
    const measure=n=>n.toLocaleString('zh-CN',{maximumSignificantDigits:4,notation:n>=10000?'compact':'standard'});
    return showMetrics([
      ['map','地块面积',measure(fieldArea(activeField)),'m²','','paint'],
      ['box','已铺田格',tiles.filter(Boolean).length,'/ 96',`<span class="matrix">${miniature}</span>`,'paint'],
      ['pin','途经点',stops.length,'个',trace,'plan'],
      ['route','规划里程',measure(route.meters),'m',jump,'plan']
    ]);
  }
  const avg=points.length ? fmt(points.reduce((sum,p)=>sum+p.moisture,0)/points.length) : '—';
  const count=result.cells.filter(c=>c.risk==='high').length;
  const coverage=result.coverage*100;
  const covered=result.cells.filter(c=>c.mm!=null).length;
  const first=ranked.slice(0,3).map(c=>zone(c.i)).join(' · ');
  const matrix=result.cells.map(c=>`<i class="${c.risk}"></i>`).join('');
  const area=activeField?fieldArea(activeField):config.width*config.height;
  const valid=fmt(area*result.coverage);
  showMetrics([
    ['drop','平均含水率',avg,'%',distribution(),'records',points.length?'读数分布 · '+points.length+' 条':'等待采样'],
    ['focus','可估算面积占比',points.length?fmt(coverage):'—','%','','water',points.length?validation(result,true):'等待采样'],
    ['warning','高风险分区',covered?count:'—',covered?'/ '+covered:'',`<span class="matrix">${matrix}</span>`,'risk',
      first?'优先 '+first:covered?'可估算区无需补水':'等待补测'],
    ['insight','建议灌溉量',covered?waterVolume(result.liters):'—','m³',jump,'analysis',covered?'计入 '+valid+' m²':'尚无可估算分区']
  ]);
}
function showMetrics(metrics){
  $('stats').innerHTML=metrics.map(([symbol,label,n,unit,graphic,to,detail],i)=>`<button class="metric ${i===3?'pine':''}" data-to="${to}">
    <span><span class="metric-label">${icon(symbol)}${label}</span><strong>${n}<small>${unit}</small></strong>
    ${detail?`<span class="metric-note">${detail}</span>`:''}</span>${graphic}</button>`).join('');
}
$('stats').onclick=e=>{
  const to=e.target.closest('button')?.dataset.to;
  if(to==='analysis' || to==='records')showPage(to);
  else if(to==='paint' || to==='plan'){
    if(!$('editField').disabled)openStudio(false,to);
  }
  else if(to)setLayer(to);
};

function renderAnalysis(ranked){
  const missing=result.cells.filter(c=>c.mm===null).length;
  const total=result.cells.filter(c=>c.risk!=='outside').length;
  const summary=result.coverage ?
    `可估算 ${total-missing} 个分区，其中 ${ranked.length} 个建议补水。${missing?('另有 '+missing+' 个分区待补测，未计入总量。'):''}` :
    '暂无可估算分区，请先补充采样。';
  $('advice').innerHTML=`<span class="metric-label">${icon('insight')} 可估算区建议灌溉量</span>
    <strong>${result.coverage?waterVolume(result.liters):'—'}<small>m³</small></strong>
    <p>${summary}</p><p>${validation(result,true)}</p><p>目标含水率 ${config.target}%　有效降雨 ${config.rain} mm</p>
    <button id="adjust">${icon('tune')} 调整决策参数</button>`;
  $('adjust').onclick=()=>$('settings').click();
  $('rank').replaceChildren();
  if(!ranked.length)$('rank').textContent=missing?'请先补充采样。':'当前参数下无需补水。';
  ranked.slice(0,5).forEach(c=>{
    const button=document.createElement('button');
    button.innerHTML=`<b>${zone(c.i)}</b><span class="${c.risk}">${riskNames[c.risk]}</span><span>${fmt(c.moisture)}%</span><span>${fmt(c.mm)} mm</span>${icon('arrow')}`;
    button.onclick=()=>{showPage('overview');setLayer('risk');showDetail('zone',c.i);};
    $('rank').append(button);
  });
  $('mae').textContent='空间 kNN · '+validation(result)+'。可估算面积占比只反映有结果的田格比例，无法代表准确率。';
  $('algorithm').textContent=`按距离对至多 4 个邻近位置加权。含水率比目标低至少 5 个百分点为高风险，低于目标不足 5 个百分点为中风险，达到目标为低风险。建议毛灌水深 = max(0, 含水率差值 × 根层深度 − 有效降雨) ÷ 灌溉效率。差值按小数计。当前根层深度 ${config.depth} mm，灌溉效率 ${fmt(config.efficiency*100)}%。`;
  $('algorithm').append(document.createElement('p'));
  $('algorithm').lastElementChild.textContent=(activeField?'汇总已排除田外格。估算按直线距离选择测点，尚未区分作物或绕开田间空隙。':'')+
    '模型参数尚未经过田间标定，建议仅供人工复核，不控制水泵。';
  $('export').disabled=!points.length;
  missionsView.recheck(missing);
  renderReport(total,missing,ranked);
  updateReading(true);
}

// 每次重算后重建当前报告。田外与待补测在地图和统计中分别表示。
function renderReport(total,missing,ranked){
  const counts={high:0,medium:0,low:0,unknown:0};
  $('reportMap').innerHTML=result.cells.map(({risk},i)=>{
    if(risk==='outside')return '<i></i>';
    counts[risk]++;
    return '<i class="'+risk+'" title="'+zone(i)+' · '+riskNames[risk]+'"></i>';
  }).join('');
  $('reportLegend').innerHTML=Object.entries(counts).map(([key,n])=>
    '<span><i class="'+key+'"></i>'+riskNames[key]+' '+n+'</span>').join('');
  $('reportDate').textContent=points.length?
    '末次采样 '+dateTime(points.at(-1)):'暂无记录';
  $('reportHeadline').textContent=!points.length?'等待首批采样':!result.coverage?'需要更多采样':
    counts.high?counts.high+' 个高风险分区':counts.medium?'部分分区低于目标':'可估算区均已达标';
  const first=ranked.slice(0,3).map(c=>zone(c.i)).join('、');
  $('reportSummary').textContent=!points.length?(survey?'请先录入本次巡田的采样数据。':'关联采样批次并采集数据后，本页会显示该地块的分析结果。'):
    '全田 '+total+' 格，已估算 '+(total-missing)+' 格。'+(missing?missing+' 格需补测。':'')+
    (first?'建议优先复核 '+first+'。':result.coverage?'计入有效降雨后，可估算分区暂无补水需求。':'');
  $('reportFigures').innerHTML=[
    ['采样记录',points.length,'条'],['可估算面积占比',points.length?fmt(100*result.coverage):'—','%'],
    ['目标含水率',fmt(config.target),'%'],['可估算区建议水量',result.coverage?waterVolume(result.liters):'—','m³']
  ].map(([label,n,unit])=>'<div><dt>'+label+'</dt><dd>'+n+'<small>'+unit+'</small></dd></div>').join('');
  $('reportValidation').textContent=points.length?validation(result)+'。可估算面积按有结果的田格计算，与准确率不同。':'';
  $('printReport').disabled=!points.length;
}
$('printReport').onclick=()=>window.print();
$('inspectRisk').onclick=()=>{showPage('overview');setLayer('risk');};
$('readReport').onclick=()=>showPage('reports');
$('goInterpret').onclick=()=>{showPage('analysis');$('modelState').scrollIntoView({block:'center'});};

// 配置只保存在本机服务进程，浏览器只接收公开元数据。
let model={revision:''},modelRequest=0;
const hub=$('hub');
const services=[
  ['Ollama','http://127.0.0.1:11434/v1','输入已安装的模型名'],
  ['LM Studio','http://127.0.0.1:1234/v1','输入已加载的模型 ID'],
  ['其他本机服务','http://127.0.0.1:8080/v1','输入模型 ID'],
  ['OpenAI','https://api.openai.com/v1','输入可用的模型 ID'],
  ['DeepSeek','https://api.deepseek.com','例如 deepseek-flash'],
  ['通义千问','https://dashscope.aliyuncs.com/compatible-mode/v1','输入可用的模型 ID']
];
function hubMessage(message='',state=''){
  $('hubStatus').hidden=!message;
  $('hubStatus').textContent=message;
  $('hubStatus').dataset.state=state;
}
function keyHint(){
  const base=$('modelBase').value.trim().replace(/\/+$/,'');
  const reuse=model.hasKey && model.base===base;
  $('modelKey').placeholder=reuse?'已保存，留空沿用当前密钥':base.startsWith('https:')?'输入服务商提供的密钥':'本机服务未启用鉴权时可留空';
}
function selectService(saved=false){
  const [name,base,hint]=services[$('provider').value];
  const cloud=base.startsWith('https:');
  $('modelBase').value=saved?model.base:base;
  $('modelBase').pattern=cloud?'https://.+':'http://(127\\.0\\.0\\.1|localhost):[0-9]{1,5}/v1/?';
  $('modelBase').title=cloud?'请填写服务商的 HTTPS 地址':'例 http://127.0.0.1:11434/v1';
  $('modelBase').readOnly=cloud && name!=='通义千问';
  $('modelId').value=saved?model.model:'';
  $('modelId').placeholder=hint;
  $('modelKey').value='';
  keyHint();
  $('hubHelp').textContent=cloud?
    '云端测试和解读可能计费。生成时发送统计摘要和最干的 5 格编号及估计值，' +
    '不发送任务名、原始坐标或设备信息。'+(name==='通义千问'?'可填写百炼工作空间专属地址。':''):
    '请先启动本机模型服务，使用兼容 Chat Completions 的 /v1 地址。';
  hubMessage();
}
function chooseService(index,saved=false){
  const cloud=services[index][1].startsWith('https:');
  $('localMode').setAttribute('aria-pressed',!cloud);
  $('cloudMode').setAttribute('aria-pressed',cloud);
  $('localMode').parentElement.style.setProperty('--active',Number(cloud));
  $('provider').replaceChildren();
  services.forEach(([name,base],i)=>{
    if(base.startsWith('https:')===cloud)$('provider').add(new Option(name,i));
  });
  $('provider').value=index;
  selectService(saved);
}
$('provider').onchange=()=>selectService();
$('modelBase').oninput=()=>{$('modelKey').value='';keyHint();};
$('modelForm').oninput=()=>hubMessage();
$('localMode').onclick=()=>{if($('localMode').getAttribute('aria-pressed')!=='true')chooseService(0);};
$('cloudMode').onclick=()=>{if($('cloudMode').getAttribute('aria-pressed')!=='true')chooseService(3);};

function useModel(next){
  const changed=model.revision!==next.revision;
  model=next;
  $('hubLaunch').classList.toggle('configured',!!model.revision);
  if(result)updateReading(changed);
}
function populateModel(){
  const idx=services.findIndex(s=>s[1]===model.base);
  const selected=idx>=0?idx:model.base?.startsWith('https:')?5:2;
  chooseService(model.revision?selected:0,!!model.revision);
  $('clearModel').hidden=!model.revision;
}
async function readModel(open){
  const serial=++modelRequest;
  try{
    const next=await api('model');
    if(serial!==modelRequest)return;
    useModel(next);
    if(!open || !hub.open)return;
    populateModel();
    $('hubFields').disabled=false;
  }catch{
    if(open && serial===modelRequest)hubMessage('无法读取配置。请确认新版本机服务已启动。','error');
  }
}
$('hubLaunch').onclick=$('openHub').onclick=()=>{
  if(rehearsal)return notify('退出演示模式后可以连接模型。');
  missionsView.pause();
  // 先按现有配置排好表单，避免网络响应让展开中的窗口突然变高。
  $('modelForm').hidden=offline;
  $('offlineHub').hidden=!offline;
  if(!offline){
    populateModel();
    $('hubFields').disabled=true;
  }
  present(hub);
  if(!offline)readModel(true);
};
$('closeHub').onclick=()=>hub.close();
hub.onclose=()=>{$('modelKey').value='';modelRequest++;};
hub.oncancel=e=>{if($('closeHub').disabled)e.preventDefault();};
async function submitModel(test,clear=false){
  const serial=++modelRequest;
  const data={revision:model.revision};
  if(clear)data.clear=true;
  else{
    data.base=$('modelBase').value.trim();
    data.model=$('modelId').value.trim();
    if($('modelKey').value)data.key=$('modelKey').value;
  }
  $('hubFields').disabled=true;
  $('closeHub').disabled=!test;
  hubMessage(test?'正在请求模型回复…':'正在更新配置…');
  try{
    const reply=await api(test?'model/test':'model',data);
    if(serial!==modelRequest)return;
    if(test)hubMessage('连接成功 · '+reply.ms+' ms　已收到模型回复。','ok');
    else{
      useModel(reply);
      hub.close();
      notify(clear?'已清除本机模型配置':'已启用 '+model.model);
    }
  }catch(e){
    if(serial===modelRequest)hubMessage(e.message,'error');
  }finally{
    if(serial===modelRequest)$('hubFields').disabled=$('closeHub').disabled=false;
  }
}
$('modelForm').onsubmit=e=>{
  e.preventDefault();
  submitModel(e.submitter===$('testModel'));
};
$('clearModel').onclick=()=>submitModel(false,true);

let reading=null,readingPending=null,readingError='';
function updateReading(reset=false){
  if(reset){reading=null;readingPending=null;readingError='';}
  const active=!!model.revision;
  const local=model.base?.startsWith('http:');
  const label=active?(local?'本机':'云端')+' · '+model.model:'';
  $('modelState').textContent=rehearsal?'演示模式仅使用本机数值分析，不调用语言模型。':offline?'请从本机平台连接模型。':!result.coverage?'有可估算分区后即可生成解读。':
    !active?'在 Model Hub 连接本机模型或云端 API。':label+(local?'':'　仅发送分区摘要和最干 5 格的编号与估计值。');
  $('interpret').disabled=!active || !result.coverage || !!readingPending;
  $('interpret').lastChild.textContent=readingPending?'正在生成…':reading?'重新生成':'生成模型解读';
  $('explanation').hidden=!reading && !readingError;
  $('explanation').textContent=readingError || reading?.text || '';
  $('readReport').hidden=!reading;
  $('reportSource').textContent=reading?.source||'';
  $('reportText').textContent=reading?.text || (readingPending?'正在生成…':!result.coverage?'等待可估算的分区数据。':
    rehearsal?'演示模式仅展示数值分析。':offline?'离线预览仅显示数值分析。':'尚未生成。在智能分析页生成后，解读会同步到这份报告。');
}
$('interpret').onclick=async()=>{
  const pending=readingPending={};
  readingError='';
  updateReading();
  try{
    const reply=await engine.explain({
      revision:model.revision,config,simulated:!survey || points.some(simulated),
      points:points.map(({x,y,moisture})=>({x,y,moisture})),
      mask:result.cells.map(c=>c.risk!=='outside')
    });
    if(readingPending===pending)reading={text:reply.text,source:model.model+'　·　'+new Date().toLocaleString()};
  }catch(e){
    if(readingPending===pending)readingError='未能生成解读。'+e.message;
  }finally{
    if(readingPending===pending){readingPending=null;updateReading();}
  }
};

function render(){
  const number=activeField?.serial??1;
  if(survey && !activeField)$('title').textContent=survey;
  else $('title').innerHTML='Field <em>'+String(Number(number)).padStart(2,'0')+'</em>';
  $('title').classList.toggle('named',!!survey && !activeField);
  $('title').title=survey;
  $('fieldScope').textContent=!activeField && survey?'独立批次':'当前田地';
  $('fieldName').textContent=currentPlot().name;
  $('mode').textContent=missionReview?'模拟任务':trial()?'模拟采样':activeField && !survey?'关联采样批次':readOnly()?'模拟数据':'本机批次';
  $('reviewBar').hidden=!missionReview || !$('missions').hidden;
  $('reviewName').textContent=missionReview?'模拟任务 · '+missionReview.name:'';
  $('add').disabled=readOnly();
  $('size').textContent=Number(config.width.toFixed(2))+' × '+Number(config.height.toFixed(2))+' m';
  $('count').textContent=points.length+(result.sites<points.length?' 条采样记录':' 个采样点');
  $('stamp').textContent=points.length?dateTime(points.at(-1)).replaceAll('-','.'):'暂无记录';
  $('stamp').title='最后上传的采样时间（本地）';
  $('rover').title='模拟小车 · 最近上传的位置';
  const planned=activeField?.stops.length;
  $('simulate').hidden=!planned || !!survey || !!missionReview;
  $('simulate').setAttribute('aria-pressed',trial());
  $('simulate').title=$('simulate').lastElementChild.textContent=trial()?'退出模拟':'模拟采样';
  $('routeLabel').textContent=missionReview || trial()?'模拟路线':planned?(points.length?'规划与采样':'规划路线'):'采样路线';
  $('route').disabled=!points.length && !planned;
  if(activeField && !points.length)$('count').textContent='暂无采样记录';
  const context=missionReview?[currentPlot().name,'模拟任务 · '+missionReview.name,points.length+' 个采样点']:
    activeField?[activeField.name,trial()?'模拟采样':survey||'未关联批次',fmt(fieldArea(activeField))+' m²']:
    [survey||demoLayout.name,$('mode').textContent,$('size').textContent];
  const mock=points.length>0 && readOnly();
  $('dataSource').classList.toggle('simulated',mock);
  $('reports').classList.toggle('simulated',mock);
  const pageNames={analysis:'智能分析',records:'采样记录',reports:'分析报告'};
  document.querySelectorAll('.context').forEach(p=>{
    const title=pageNames[p.closest('section').id];
    const parts=context.filter(part=>!mock || !['模拟采样','模拟数据'].includes(part));
    p.textContent=[title,...parts].join('　/　');
    if(mock){
      const badge=document.createElement('span');
      badge.className='sim-badge';
      badge.textContent='模拟数据';
      p.prepend(badge);
    }
  });
  const ranked=result.cells.map((c,i)=>({...c,i})).filter(c=>c.mm>0).sort((a,b)=>b.mm-a.mm);
  renderStats(ranked);
  renderAnalysis(ranked);
  $('rowCount').textContent=points.length;
  $('recordNote').textContent=missionReview || trial()?'按规划途经点生成的临时模拟读数，未写入数据库。':activeField && !survey?'尚无采样数据。选择采样批次，或在任务中心完成巡田后从任务记录查看样本。':readOnly()?(rehearsal?'演示模式仅使用临时样本。':'模拟数据仅供预览。请切换至独立批次录入实测数据。'):
    (points.length?'坐标原点位于地块左上角，记录按上传顺序排列。':'该批次暂无采样记录。');
  $('rows').replaceChildren();
  points.forEach((p,i)=>{
    const row=$('rows').insertRow();
    for(const v of [i+1,p.id,new Date(p.time).toLocaleString(),p.x+', '+p.y,p.moisture+'%',p.modules?JSON.stringify(p.modules):'—'])
      row.insertCell().textContent=v;
  });
  selected=ranked[0]?.i ?? result.cells.findIndex(c=>c.risk!=='outside');
  sample=survey || trial() || missionReview?points.length-1:3;
  renderModel();
  closeDetail();
  if(!$('missions').hidden)missionsView.enter();
}

// 可重复的空间梯度样本，仅送往只读估算接口。与实际任务和模拟边界分别管理。
function simulatedPoints(field){
  const end=Date.now();
  return field.stops.map((i,k)=>{
    const u=(i%12+.5)/12,v=(Math.floor(i/12)+.5)/8;
    return {id:'SIM-'+zone(i),x:u*field.width,y:v*field.height,
      time:new Date(end-(field.stops.length-1-k)*60000).toISOString(),
      moisture:Math.round((13+12*u+8*v+3*Math.sin(9*u+5*v))*10)/10,modules:{simulated:true}};
  });
}
async function load(name=survey,cfg=config,field=activeField,run=trial() && field===activeField && !name,
  review=field===activeField && name===survey?missionReview:null){
  if(name && book.fields.some(f=>f.survey===name && f.id!==field?.id))
    throw Error('该采样批次已关联其他地块，请从地块列表打开，或先解除原关联。');
  const next=review?review.samples:name ? (await api('points?survey='+encodeURIComponent(name))).points :
    run?(trial()?points:missionReview?.priorTrial || simulatedPoints(field)):field?[]:demo;
  if(next.some(simulated) && !next.every(simulated))throw Error('批次中同时存在模拟和未标记的读数，请分批分析');
  if(field && next.some(p=>!inside(field,p)))throw Error('该批次含地块范围外的测点，请核对批次、尺寸和拼田边界。');
  const data=offline && !field ? preview() : next.length ? await engine.analyze({points:next,config:cfg}) : {
    cells:Array.from({length:96},(_,i)=>({x:(i%12+.5)*cfg.width/12,y:(Math.floor(i/12)+.5)*cfg.height/8,
      moisture:null,risk:'unknown',mm:null,liters:null,nearest:null,neighbors:0})),coverage:0,mae:null,liters:0
  };
  if(field)trimResult(data,field);
  if(field && field.survey!==name)field={...field,survey:name};
  if(field!==activeField){
    remember(field);
    activeField=field;
    projection=null;
    cover=true;
    view.yaw=.32;view.pitch=.49;
    $('route').checked=true;
    $('notice').hidden=true;
    setLayer('terrain',false);
  }
  missionReview=review;
  survey=name;config=cfg;points=next;result=data;
  $('error').hidden=!storageError;
  $('error').textContent=storageError;
  render();
}
let noticeTimer;
function notify(text){
  $('notice').textContent=text;
  $('notice').hidden=false;
  clearTimeout(noticeTimer);
  noticeTimer=setTimeout(()=>$('notice').hidden=true,2400);
}
async function refresh(initial=false){
  const controls=['refresh','source','settings','add','switchField','editField','changeSurvey','startReading','simulate','openElevation','openSettings','exitReview'];
  controls.forEach(id=>$(id).disabled=true);
  try{
    await load();
    if(!initial)notify(offline && !activeField?'已重新载入离线样本':'已刷新 · '+points.length+' 条记录');
  }catch(e){
    $('error').hidden=false;
    if(initial && activeField && survey){
      const fieldName=activeField.name;
      activeField=null;
      await load('',defaults,null);
      $('error').hidden=false;
      $('error').textContent=fieldName+' 载入失败，暂显演示地块。请在地块列表中重新打开。'+e.message;
    }else $('error').textContent=(result?'未更新，当前显示上次结果。':'未能载入。')+e.message+' 请检查本机服务及地块尺寸。';
  }finally{
    controls.forEach(id=>$(id).disabled=false);
    $('add').disabled=readOnly();
  }
}
$('refresh').onclick=()=>refresh();
$('simulate').onclick=async()=>{
  if(offline)return notify('模拟采样需要本机算法，请打开 127.0.0.1:8000');
  const controls=['simulate','refresh','source','settings','switchField','editField','openElevation','openSettings'];
  controls.forEach(id=>$(id).disabled=true);
  try{
    const run=!trial();
    await load('',config,activeField,run);
    $('route').checked=true;
    setLayer('terrain');
    notify(run?'模拟采样完成 · '+points.length+' 个点 · 未写入数据库':'已退出模拟');
  }catch(e){notify('未能模拟采样。'+e.message);}
  finally{controls.forEach(id=>$(id).disabled=false);}
};
$('changeSurvey').onclick=()=>$('source').click();
$('startReading').onclick=()=>$('add').click();

$('export').onclick=()=>{
  if(!result)return;
  const lines=result.cells.map((c,i)=>c.risk==='outside'?null:[zone(i),c.x,c.y,c.moisture,riskNames[c.risk],c.mm,c.liters,
    config.width,config.height,config.target,config.depth,config.efficiency,config.rain].join(',')).filter(Boolean);
  lines.unshift('分区,X_m,Y_m,估计含水率_%,风险,建议_mm,建议_L,宽_m,高_m,目标_%,根深_mm,效率,降雨_mm');
  const a=document.createElement('a');
  a.href=URL.createObjectURL(new Blob(['\uFEFF'+lines.join('\r\n')],{type:'text/csv;charset=utf-8'}));
  a.download=(missionReview?'模拟任务-'+missionReview.name:survey||'模拟数据')+'-分区建议.csv';a.click();
  setTimeout(()=>URL.revokeObjectURL(a.href),1000);
};
function dialog(title,help,fields,action){
  $('caption').textContent=title;
  $('message').textContent='';
  $('fields').replaceChildren();
  const note=document.createElement('p');
  note.textContent=help;$('fields').append(note);
  const lockSize=!!activeField || (!fields.some(f=>f[0]==='survey') && !survey);
  for(const [key,label,value,min,max] of fields){
    const line=document.createElement('label'), input=document.createElement('input');
    line.textContent=label;input.name=key;input.value=value;
    if(min!==undefined){
      input.type='number';input.step='any';input.min=min;input.max=max;
    }else input.maxLength=64;
    input.required=key!=='survey';
    input.readOnly=offline || (lockSize && ['width','height'].includes(key));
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
  present($('modal'));
}
$('modal').oncancel=e=>{if($('submit').disabled)e.preventDefault();};
$('close').onclick=()=>$('modal').close();
const dimensions=cfg=>[['width','地块宽度 (m)',cfg.width,0.01,10000],['height','地块高度 (m)',cfg.height,0.01,10000]];
$('source').onclick=()=>{
  if(activeField)return dialog('关联采样批次','输入本机数据库中的批次名，或用新名称开始采样。留空解除关联，已采集的数据保留。',
    [['survey','批次名',survey],...dimensions(config)],({survey:name})=>
      load(name,{...savedConfig(name,activeField),width:activeField.width,height:activeField.height},activeField,false,null));
  dialog('选择独立批次','输入批次名打开独立数据，填入新名称可首次采样。留空返回试验田。需要绑定具体田地时，请先切换到该田。',
    [['survey','批次名',survey],...dimensions(config)],async ({survey:name,width,height})=>{
      await load(name,name?{...savedConfig(name,null),width,height}:layoutConfig(null),null,false,null);
      if(name)rememberConfig();
    });
  const fields=$('form').elements;
  fields.survey.oninput=()=>{
    const saved=savedConfig(fields.survey.value.trim(),null);
    fields.width.value=saved.width;
    fields.height.value=saved.height;
  };
};
$('settings').onclick=()=>dialog('空间 kNN · 决策参数',rehearsal?'演示参数仅在当前页面生效，刷新后恢复初始值。':'参数按田地保存在当前浏览器。独立批次单独保存。切换批次时请复核有效降雨等参数。',
  [...dimensions(config),['target','目标含水率 (%)',config.target,0.01,100],['depth','根层深度 (mm)',config.depth,1,5000],
   ['efficiency','灌溉效率 (%)',config.efficiency*100,0.01,100],['rain','有效降雨 (mm)',config.rain,0,5000]],
  async v=>{
    await load(survey,{...v,efficiency:v.efficiency/100});
    rememberConfig();
  });
function rememberConfig(){
  try{setStored(configKey(survey,activeField),JSON.stringify(config));}
  catch{notify('当前参数已生效，但未能保存在浏览器中。');}
}
$('add').onclick=()=>dialog('录入采样','按当前时间保存到本机。坐标从地块左上角向右、向下递增。',
  [['id','采样编号','P'+Date.now()],['x','X (m)','',0,config.width],['y','Y (m)','',0,config.height],
   ['moisture','体积含水率 (%)','',0,100]],async v=>{
    checkBook();
    if(activeField && !inside(activeField,v))throw Error('该位置在田外，请选择已铺设的田格。');
    await api('points',{survey,points:[{...v,time:new Date().toISOString()}]});
    try{await load();}catch(e){$('modal').close();$('error').hidden=false;$('error').textContent='已保存，请核对地块尺寸并刷新。'+e.message;}
  });

if(offline){
  const hint='这是离线预览。请在 Aqua-System 目录运行 python3 server.py，访问 http://127.0.0.1:8000/，即可切换批次、录入采样并重新计算。';
  $('source').onclick=()=>dialog('选择采样批次',hint,[],()=>{});
  $('settings').onclick=()=>dialog('决策参数',hint,[...dimensions(config),['target','目标含水率 (%)',25],['depth','根层深度 (mm)',200],['efficiency','灌溉效率 (%)',80],['rain','有效降雨 (mm)',0]],()=>{});
}

// 等高线仅用于背景装饰，和田间数据图层分离。
$('contours').innerHTML=Array.from({length:32},(_,i)=>{
  const d=i*12;
  return `<path d="M${1020+d} -20 C${1020+d} ${120+d/2} ${1200+d} ${90+d} ${1240+d} ${235+d} S${1370+d} ${365+d} 1540 ${428+d}"/>
    <path d="M-10 ${370+d} C${125+d/5} ${394+d} ${70+d} ${515+d} ${240+d} ${592+d} S${390+d} ${762+d} ${500+d} 990"/>`;
}).join('');


// 直接打开 HTML 时读取由 decision.analyze(demo, defaults) 生成的只读快照。
function preview(id='previewData'){
  const snapshot=JSON.parse($(id).textContent);
  snapshot.cells=snapshot.cells.map(([x,y,moisture,risk,mm,liters,nearest,neighbors])=>
    ({x,y,moisture,risk,mm,liters,nearest,neighbors}));
  return snapshot;
}

// 地块模型与实际巡田独立保存，田格编号始终对应 API 的行优先顺序。
const center=(i,projector)=>projector((i%12+.5)/12,(Math.floor(i/12)+.5)/8);

// 已闭合的本地米制环，首环为外边界。线段相切、共线重叠也算接触。
function segmentsTouch(a,b,c,d){
  const eps=1e-9;
  for(let k=0;k<2;k++){
    if(Math.max(a[k],b[k])+eps<Math.min(c[k],d[k]) || Math.max(c[k],d[k])+eps<Math.min(a[k],b[k]))return false;
  }
  function side(p,q,r){
    const dx=q[0]-p[0],dy=q[1]-p[1],cross=dx*(r[1]-p[1])-dy*(r[0]-p[0]);
    return Math.abs(cross)<=eps*(Math.abs(dx)+Math.abs(dy))?0:Math.sign(cross);
  }
  return side(a,b,c)*side(a,b,d)<=0 && side(c,d,a)*side(c,d,b)<=0;
}

// 水平射线奇偶规则，1 表示内部，0 表示边上，-1 表示外部。
function ringSide(ring,p){
  const [x,y]=p;
  let side=-1;
  for(let i=1;i<ring.length;i++){
    const a=ring[i-1],b=ring[i];
    if(segmentsTouch(a,b,p,p))return 0;
    if((a[1]>y)!==(b[1]>y) && x<a[0]+(y-a[1])*(b[0]-a[0])/(b[1]-a[1]))side=-side;
  }
  return side;
}

function segmentInField(rings,a,b){
  return rings.every((ring,k)=>ringSide(ring,a)===(k?-1:1) &&
    !ring.some((point,i)=>i && segmentsTouch(a,b,ring[i-1],point)));
}

function buildBoundary(rings){
  if(!Array.isArray(rings) || !rings.length)throw Error('请提供外边界轨迹。');
  const distance=(a,b)=>Math.hypot(a[0]-b[0],a[1]-b[1]);
  function bounds(ring){
    const x=ring.map(p=>p[0]),y=ring.map(p=>p[1]);
    const origin=[Math.min(...x),Math.min(...y)];
    return {origin,width:Math.max(...x)-origin[0],height:Math.max(...y)-origin[1]};
  }
  // Douglas–Peucker 迭代简化，首尾重合时先选离起点最远的点分开两段。
  function simplify(ring,tolerance){
    const keep=new Set([0,ring.length-1]),stack=[[0,ring.length-1]];
    while(stack.length){
      const [lo,hi]=stack.pop(),[x,y]=ring[lo];
      const dx=ring[hi][0]-x,dy=ring[hi][1]-y,len2=dx*dx+dy*dy;
      let max=tolerance,split=-1;
      for(let i=lo+1;i<hi;i++){
        const u=ring[i][0]-x,v=ring[i][1]-y;
        const t=len2?Math.max(0,Math.min(1,(u*dx+v*dy)/len2)):0;
        const d=Math.hypot(u-t*dx,v-t*dy);
        if(d>max){max=d;split=i;}
      }
      if(split>=0){keep.add(split);stack.push([lo,split],[split,hi]);}
    }
    return ring.filter((_,i)=>keep.has(i));
  }
  function crosses(ring){
    for(let i=1;i<ring.length;i++){
      for(let j=i+2;j<ring.length;j++){
        if(i===1 && j===ring.length-1)continue;
        if(segmentsTouch(ring[i-1],ring[i],ring[j-1],ring[j]))return true;
      }
    }
    return false;
  }
  const touch=(a,b)=>a.some((p,i)=>i && b.some((q,j)=>j && segmentsTouch(a[i-1],p,b[j-1],q)));
  const areaOf=r=>Math.abs(r.slice(1).reduce((s,[x,y],i)=>
    s+(r[i][0]-r[0][0])*(y-r[0][1])-(r[i][1]-r[0][1])*(x-r[0][0]),0))/2;
  let count=0;
  const [outline,...holes]=rings.map((raw,k)=>{
    const name=k?'禁区 '+k:'外边界';
    if(!Array.isArray(raw) || raw.length<4)throw Error(name+' 至少需要三个顶点和一个闭合点。');
    count+=raw.length;
    if(count>4096)throw Error('轨迹合计最多 4096 点，请先降采样。');
    if(!raw.every(p=>Array.isArray(p) && p.length===2 && p.every(Number.isFinite)))
      throw Error(name+' 每个点都需要有效的 x、y 米制坐标。');
    const {width,height}=bounds(raw);
    if(distance(raw[0],raw.at(-1))>Math.min(.5,.05*width,.05*height))throw Error(name+' 未闭合，请回到起点。');
    const ring=raw.slice(0,-1).filter((p,i)=>!i || distance(p,raw[i-1])>0);
    if(distance(ring[0],ring.at(-1))>0)ring.push(ring[0]);
    if(crosses(ring))throw Error(name+' 有自交或重叠，请检查点序。');
    if(!areaOf(ring))throw Error(name+' 面积为零，请检查轨迹。');
    return k?simplify(ring,0):ring;
  });
  const encloses=(outer,hole)=>ringSide(outer,hole[0])===1 && !touch(outer,hole);
  holes.forEach((hole,k)=>{
    if(!encloses(outline,hole))throw Error('禁区 '+(k+1)+' 必须完全位于外边界内。');
    for(const other of holes.slice(0,k)){
      if(touch(hole,other) || ringSide(other,hole[0])>0 || ringSide(hole,other[0])>0)
        throw Error('禁区之间不能相交、相接或嵌套。');
    }
  });
  const box=bounds(outline);
  const simple=simplify(outline,Math.min(.02,.002*box.width,.002*box.height));
  const outer=areaOf(simple) && !crosses(simple) && holes.every(h=>encloses(simple,h))?simple:outline;
  const {origin,width,height}=bounds(outer);
  if(width<.01 || width>10000 || height<.01 || height>10000)throw Error('地块宽高应在 0.01 到 10000 米之间。');
  const local=[outer,...holes].map(r=>r.map(([x,y])=>[x-origin[0],y-origin[1]]));
  const area=areaOf(outer)-holes.reduce((sum,h)=>sum+areaOf(h),0);
  const tiles=Array.from({length:96},(_,i)=>{
    const col=i%12,row=Math.floor(i/12);
    const x=col*width/12,y=row*height/8,X=(col+1)*width/12,Y=(row+1)*height/8;
    if(ringSide(local[0],[(x+X)/2,(y+Y)/2])!==1)return 0;
    // 禁区可能比单格更小，检查相交及双向包含，不能只检查格心。
    const cell=[[x,y],[X,y],[X,Y],[x,Y],[x,y]];
    return local.some((h,k)=>k && (ringSide(cell,h[0])>=0 || ringSide(h,cell[0])>=0 || touch(cell,h)))?0:5;
  });
  if(!tiles.some(Boolean))throw Error('当前网格没有可用田格，请检查边界和禁区。');
  return {rings:local,origin,width,height,area,tiles};
}

// 两个格心都在田内，连线仍可能穿过狭长缺口。只缓存固定边界的判断。
function canCross(boundary,i,j){
  if(!boundary)return true;
  if(!boundaryEdges.has(boundary))boundaryEdges.set(boundary,new Map());
  const edges=boundaryEdges.get(boundary);
  const key=Math.min(i,j)*96+Math.max(i,j);
  if(!edges.has(key)){
    const pos=k=>[(k%12+.5)*boundary.width/12,(Math.floor(k/12)+.5)*boundary.height/8];
    edges.set(key,segmentInField(boundary.rings,pos(i),pos(j)));
  }
  return edges.get(key);
}

// 四邻域 A*，边长按实际米数计算。手动连线和自动扫行共用通行约束。
function plan(field){
  const {tiles,stops,width,height,blocked=[],boundary}=field;
  if(!stops.length)return {path:[],meters:0};
  const allowed=i=>tiles[i] && !blocked.includes(i);
  if(stops.some(i=>!allowed(i)))return null;
  const dx=width/12,dy=height/8;
  const distance=(a,b)=>Math.abs(a%12-b%12)*dx+Math.abs(Math.floor(a/12)-Math.floor(b/12))*dy;
  const path=[stops[0]];
  let meters=0;
  for(const end of stops.slice(1)){
    const start=path.at(-1), open=new Set([start]), prev=[], cost=Array(96).fill(Infinity);
    cost[start]=0;
    while(open.size){
      let i,score=Infinity;
      for(const k of open){
        const estimate=cost[k]+distance(k,end);
        if(estimate<score){score=estimate;i=k;}
      }
      if(i===end)break;
      open.delete(i);
      for(const j of [i-1,i+1,i-12,i+12]){
        if(!allowed(j) || Math.abs(i%12-j%12)>1)continue;
        const g=cost[i]+distance(i,j);
        if(g>=cost[j])continue;
        if(!canCross(boundary,i,j))continue;
        cost[j]=g;
        prev[j]=i;
        open.add(j);
      }
    }
    if(!Number.isFinite(cost[end]))return null;
    meters+=cost[end];
    const leg=[];
    for(let i=end;i!==start;i=prev[i])leg.push(i);
    path.push(...leg.reverse());
  }
  return {path,meters};
}

// 每段田格保留两端和间隔采样点。断开的行段由 A* 在田内绕行。
function autoStops(field,direction,spacing,targets=null){
  // 补测只在目标格停靠，连接它们的 A* 路线仍可经过其他可通行格。
  const available=field.tiles.map((t,i)=>!!t && !field.blocked?.includes(i) && (!targets || targets.has(i)));
  const count=available.filter(Boolean).length;
  if(!count)return null;
  let best=null;
  for(const vertical of direction==='auto'?[false,true]:[direction==='column']){
    const rows=vertical?12:8,cols=vertical?8:12;
    for(const reverse of [false,true]){
      const stops=[];
      let backward=reverse;
      for(let r=0;r<rows;r++){
        const before=stops.length;
        let run=0,last;
        for(let c=0;c<=cols;c++){
          const k=backward?cols-1-c:c;
          const i=vertical?k*12+r:r*12+k;
          const valid=c<cols && available[i];
          if(run && (!valid || !canCross(field.boundary,last,i))){
            if(stops.at(-1)!==last)stops.push(last);
            run=0;
          }
          if(valid){
            if(run%spacing===0)stops.push(i);
            run++;
            last=i;
          }
        }
        if(stops.length!==before)backward=!backward;
      }
      const route=plan({...field,stops});
      if(!route || (!targets && new Set(route.path).size!==count))continue;
      if(!best || route.meters<best.meters)best={stops,meters:route.meters};
    }
  }
  return best?.stops??null;
}
function exclusions(field,projector){
  if(!field?.blocked?.length)return '';
  return '<g class="no-go">'+field.blocked.map(i=>{
    const x=i%12,y=Math.floor(i/12);
    const pt=(u,v)=>projector((x+u)/12,(y+v)/8);
    return `<polygon points="${[pt(0,0),pt(1,0),pt(1,1),pt(0,1)].join(' ')}"/>
      <path d="M${pt(.3,.3)}L${pt(.7,.7)}M${pt(.3,.7)}L${pt(.7,.3)}"/>`;
  }).join('')+'</g>';
}
function plannedPath(field,projector,editing=false){
  if(!field.stops.length)return '';
  const line=plan(field).path.map(i=>center(i,projector)).join(' ');
  const r=editing?30:18;
  const dots=field.stops.map((i,k)=>{
    const [x,y]=center(i,projector);
    return `<g transform="translate(${x} ${y})"><circle r="${r}" fill="${k===0?'#18493f':'#c4572d'}"/>
      <text y="1" font-size="${r*1.13}">${k+1}</text></g>`;
  });
  return `<g class="planned"><polyline points="${line}"/><polyline points="${line}"/>${dots}</g>`;
}

function renderModel(quick=false){
  const field=currentPlot();
  const poster=threeD && cover && field.id==='demo' && !field.elevation;
  $('terrainCanvas').hidden=poster;
  $('plot').classList.toggle('generated',!poster);
  $('plot').classList.toggle('overhead',!threeD);
  $('modelView').setAttribute('aria-pressed',threeD);
  $('flatView').setAttribute('aria-pressed',!threeD);
  if(!quick){
    const elevation=$('openElevation');
    elevation.lastElementChild.textContent=field.elevation?'地形管理':'地形导入';
    elevation.title=elevation.ariaLabel=field.elevation?'管理 2.5D 地形':'导入 2.5D 地形';
    if(activeField && !points.length){
      $('stamp').textContent=threeD?'拖动模型旋转视角':'俯视图';
      $('stamp').title=threeD?'左右旋转，上下调整俯角':'切换到 3D 后可旋转视角';
    }
  }
  $('resetView').hidden=!threeD || poster;
  const surface=threeD && field.elevation?importedSurface(field,field.elevation):null;
  projection=poster?null:renderTerrain($('terrainCanvas'),field,threeD?view.yaw:0,threeD?view.pitch:Math.PI/2,quick,surface);
}
function setView(spatial){
  if(!result || (threeD===spatial && !cover))return;
  threeD=spatial;
  cover=false;
  renderModel();
  closeDetail();
  revealField();
  notify(threeD?'3D · 拖动田块旋转视角':'俯视 · 上方为地块 Y 轴起点');
}
$('flatView').onclick=()=>setView(false);
$('modelView').onclick=()=>setView(true);
$('resetView').onclick=()=>{
  view.yaw=.32;view.pitch=.49;
  cover=true;
  renderModel();
  closeDetail();
};

let suppressTap=false;
function orbit(target,camera,redraw){
  target.addEventListener('pointerdown',e=>{
    if(e.button!==0 || !e.isPrimary || (target===$('map') && !threeD))return;
    const {yaw,pitch}=camera;
    const w=target.clientWidth;
    let dragging=false,frame;
    target.onpointermove=move=>{
      if(move.pointerId!==e.pointerId)return;
      const dx=move.clientX-e.clientX,dy=move.clientY-e.clientY;
      if(!dragging && Math.hypot(dx,dy)<5)return;
      dragging=true;
      target.setPointerCapture(e.pointerId);
      camera.yaw=yaw+dx*5/w;
      camera.pitch=Math.max(.25,Math.min(1.35,pitch+dy*3/w));
      if(!frame)frame=requestAnimationFrame(()=>{frame=null;redraw(true);});
    };
    target.onpointerup=target.onpointercancel=target.onpointerleave=()=>{
      target.onpointermove=target.onpointerup=target.onpointercancel=target.onpointerleave=null;
      if(!dragging)return;
      cancelAnimationFrame(frame);
      redraw(false);
      suppressTap=true;
      setTimeout(()=>suppressTap=false,0);
    };
  });
}
orbit($('map'),view,quick=>{cover=false;renderModel(quick);closeDetail();});

const picker=$('fieldPicker');
function layoutConfig(f){
  const cfg=savedConfig(f?.survey,f);
  return f?{...cfg,width:f.width,height:f.height}:cfg;
}
async function openField(f){
  await load(f?.survey||'',layoutConfig(f),f,false,null);
}
async function selectField(f){
  picker.inert=true;
  $('unlinkSurvey').hidden=true;
  try{
    await openField(f);
    picker.close();
    revealField();
    if(!quietMotion.matches)$('fieldName').animate([{opacity:.1,translate:'0 5px'},{opacity:1,translate:'0 0'}],{duration:340});
  }catch(e){
    $('pickerError').hidden=false;
    $('pickerError').textContent=e.message;
    if(f?.survey){
      $('unlinkSurvey').hidden=false;
      $('unlinkSurvey').onclick=()=>selectField({...f,survey:''});
    }
  }finally{picker.inert=false;}
}
$('switchField').onclick=()=>{
  missionsView.pause();
  $('fieldList').replaceChildren();
  $('pickerError').hidden=$('unlinkSurvey').hidden=true;
  [demoLayout,...book.fields].forEach((f,i)=>{
    const button=document.createElement('button');
    const active=i?f.id===activeField?.id:!activeField && !survey;
    button.setAttribute('aria-pressed',active);
    button.innerHTML=`<canvas width="224" height="126"></canvas><span><b></b><small>Field ${String(Number(f.serial??1)).padStart(2,'0')}　·　${fmt(fieldArea(f))} m²</small></span>${active?icon('check'):''}`;
    button.querySelector('b').textContent=f.name;
    renderTerrain(button.querySelector('canvas'),f,.35,.63,true);
    button.onclick=()=>selectField(i?f:null);
    $('fieldList').append(button);
  });
  const box=$('switchField').getBoundingClientRect();
  present(picker);
  picker.style.left=Math.max(8,Math.min(innerWidth-picker.offsetWidth-8,box.left+(box.width-picker.offsetWidth)/2))+'px';
  picker.style.top=Math.max(12,Math.min(innerHeight-picker.offsetHeight-14,box.bottom+8))+'px';
};
$('closePicker').onclick=()=>picker.close();
picker.onclick=e=>{
  if(e.target!==picker)return;
  const r=picker.getBoundingClientRect();
  if(e.clientX<r.left || e.clientX>r.right || e.clientY<r.top || e.clientY>r.bottom)picker.close();
};

// 模拟定位数据和导入文件都经由同一个建模入口。示例点为局部米制坐标。
const exampleRings=[
  [[[0,0],[35,0],[35,15],[60,15],[60,40],[0,40],[0,0]]],
  [[[0,0],[60,0],[60,40],[0,40],[0,0]],[[22,16],[38,16],[38,24],[22,24],[22,16]]],
  [[[0,7],[31,0],[55,10],[55,32],[43,42],[8,39],[0,25],[0,7]]]
];
function mockSurvey(index){
  return exampleRings[index].map(ring=>{
    const samples=[];
    for(let i=1;i<ring.length;i++){
      const [x,y]=ring[i-1],dx=ring[i][0]-x,dy=ring[i][1]-y;
      const count=Math.ceil(Math.hypot(dx,dy)/2);
      for(let j=0;j<count;j++)samples.push([x+dx*j/count,y+dy*j/count]);
    }
    return [...samples,ring[0]];
  });
}
function parseTrack(csv){
  const rings=[];
  let ring=[];
  const lines=csv.trim().split(/\r?\n/);
  if(!/^x\s*,\s*y$/i.test(lines[0]))throw Error('首行应为 x,y。请使用本地米制坐标。');
  for(let i=1;i<lines.length;i++){
    const line=lines[i].trim();
    if(!line){ring=[];continue;}
    const parts=line.split(',').map(s=>s.trim());
    if(parts.length!==2 || parts.some(n=>!/^[-+]?(?:\d+\.?\d*|\.\d+)$/.test(n)))
      throw Error('第 '+(i+1)+' 行需要两个数字，用英文逗号隔开。');
    if(!ring.length)rings.push(ring);
    ring.push(parts.map(Number));
  }
  return rings;
}

const mapping=$('mapping');
let scanned=null;
function scanError(message){
  scanned=null;
  $('useBoundary').disabled=true;
  $('boundaryMap').replaceChildren();
  $('boundaryStats').replaceChildren();
  $('mappingError').hidden=false;
  $('mappingError').textContent=message;
}
function showScan(raw,simulated){
  try{
    const boundary=buildBoundary(raw);
    const {origin,width,height,rings,tiles,area}=boundary;
    const scale=Math.min(578/width,349/height);
    const w=width*scale,h=height*scale;
    const outline=r=>r.map(([x,y])=>[x*scale,y*scale]).join(' ');
    const points=raw.flat();
    const cells=tiles.map((t,i)=>t?
      `<rect x="${i%12*w/12}" y="${Math.floor(i/12)*h/8}" width="${w/12}" height="${h/8}"/>`:'').join('');
    const paths=rings.map((r,k)=>`<polyline points="${outline(r)}" class="${k?'pond':'edge'}"/>`).join('');
    const dots=points.map(([x,y])=>`<circle cx="${(x-origin[0])*scale}" cy="${(y-origin[1])*scale}" r="3.3"/>`).join('');
    $('boundaryMap').innerHTML=`<g transform="translate(${(640-w)/2} ${(400-h)/2})">
      <g class="trace-grid">${cells}</g>${paths}<g class="trace-dots">${dots}</g></g>`;
    $('boundaryStats').innerHTML=[
      ['轨迹点',points.length,'个'],['轮廓净面积',fmt(area),'m²'],
      ['入选网格',tiles.filter(Boolean).length,'格'],['网格面积',fmt(fieldArea(boundary)),'m²']
    ].map(([label,n,unit])=>`<div>${label}<b>${n}<small>${unit}</small></b></div>`).join('');
    $('mappingError').hidden=true;
    $('useBoundary').disabled=false;
    // 原始米制点用于复核，编辑和规划只使用平移后的轮廓。
    scanned={...boundary,raw,simulated};
  }catch(e){scanError(e.message);}
}
function scanExample(){
  const option=$('boundaryType').value;
  if(option!=='file')showScan(mockSurvey(Number(option)),true);
  else if(imported)showScan(imported,false);
}
let imported=null;
$('autoField').onclick=()=>{
  picker.close();
  $('boundaryType').value='0';
  $('csvGuide').open=false;
  scanExample();
  present(mapping);
};
$('boundaryType').onchange=scanExample;
$('closeMapping').onclick=()=>mapping.close();
$('importTrack').onclick=()=>$('trackFile').click();
$('trackFile').onchange=async e=>{
  const file=e.target.files[0];
  if(!file)return;
  e.target.value='';
  try{
    if(file.size>512*1024)throw Error('轨迹文件过大，请限制在 512 KB 以内。');
    imported=parseTrack(await file.text());
    if(!$('boundaryType').querySelector('[value=file]'))$('boundaryType').add(new Option('导入轨迹','file'));
    $('boundaryType').value='file';
    scanExample();
  }catch(error){
    $('boundaryType').selectedIndex=-1;
    scanError(error.message);
  }
};
$('exampleCSV').onclick=()=>{
  const rings=mockSurvey(1);
  const csv='x,y\n'+rings.map(r=>r.map(p=>p.join(',')).join('\n')).join('\n\n');
  const link=document.createElement('a');
  link.href=URL.createObjectURL(new Blob([csv],{type:'text/csv'}));
  link.download='Aqua-模拟田界与禁区.csv';
  link.click();
  setTimeout(()=>URL.revokeObjectURL(link.href),1000);
};
$('useBoundary').onclick=()=>{
  mapping.close();
  openStudio(true,'paint',scanned);
};

// 编辑期间只改草稿。保存后统一更新模型、路线与数据视图。
const studio=$('studio');
$('colAxis').innerHTML=Array.from({length:12},(_,i)=>`<span>${i+1}</span>`).join('');
$('rowAxis').innerHTML=Array.from('ABCDEFGH',letter=>`<span>${letter}</span>`).join('');
const editView={yaw:.32,pitch:.49};
let draft,undo,brush=1,mode;
const modes=['paint','plan','preview'];
const board=$('board');
const squares=Array.from({length:96},(_,i)=>{
  const b=document.createElement('button');
  b.dataset.cell=i;
  b.onclick=e=>{if(e.detail===0)applyEdit(i,i);};
  board.append(b);
  return b;
});
function chooseBrush(code){
  brush=code;
  for(const item of $('palette').children)item.setAttribute('aria-pressed',Number(item.dataset.crop)===brush);
  $('fillField').disabled=!code;
}
function studioError(message=''){
  $('studioError').textContent=message;
  $('studioError').hidden=!message;
}
function openStudio(create,initialMode='paint',boundary=null){
  picker.close();
  const source=create?boundary:activeField || {width:config.width,height:config.height,survey,
    tiles:survey?Array(96).fill(5):demoLayout.tiles,stops:[]};
  const id=source?.id,serial=source?.serial??1+Math.max(1,...book.fields.map(f=>f.serial));
  draft={
    id:id||crypto.randomUUID(),serial,name:id?source.name:'地块 '+String(serial).padStart(2,'0'),
    width:source?.width||60,height:source?.height||40,survey:source?.survey||'',
    tiles:source?[...source.tiles]:Array(96).fill(0),stops:[...(source?.stops||[])],
    blocked:[...(source?.blocked||[])],boundary:boundary || source?.boundary || null,
    elevation:source?.elevation || (!create && !survey && !activeField?book.demoElevation:null)
  };
  undo=[];
  $('rowDirection').value='auto';
  $('sampleStep').value='4';
  $('modelName').value=draft.name;
  $('modelWidth').value=draft.width;
  $('modelHeight').value=draft.height;
  $('modelWidth').readOnly=$('modelHeight').readOnly=!!draft.survey || !!draft.boundary || !!draft.elevation;
  $('modelWidth').title=$('modelHeight').title=draft.elevation?'调整尺寸前请先移除本田高程。':'';
  $('saveField').lastChild.textContent=id?'保存修改':'保存地块';
  editView.yaw=.32;editView.pitch=.49;
  if(!$('palette').children.length)buildPalette();
  chooseBrush(1);
  changeMode(initialMode);
  present(studio);
  studio.scrollTop=0;
}
$('newField').onclick=()=>openStudio(true);
$('editField').onclick=()=>openStudio(false);
$('closeStudio').onclick=()=>studio.close();
for(const key of ['width','height']){
  $(key==='width'?'modelWidth':'modelHeight').oninput=e=>{
    if(e.target.validity.valid){
      draft[key]=e.target.valueAsNumber;
      updateStudio();
    }
  };
}
function changeMode(next){
  if(next==='preview' && !draft.tiles.some(Boolean))return studioError('先从素材库拖入一块作物。');
  studioError();
  mode=next;
  $('avoid').setAttribute('aria-pressed','false');
  const k=modes.indexOf(next);
  modes.forEach(m=>$(m+'Mode').setAttribute('aria-pressed',m===mode));
  $('paintMode').parentElement.style.setProperty('--active',k);
  $('materials').hidden=mode!=='paint';
  $('itinerary').hidden=mode!=='plan';
  $('composition').hidden=mode!=='preview';
  $('previewWrap').hidden=mode!=='preview';
  $('boardWrap').hidden=mode==='preview';
  $('workspace').dataset.mode=mode;
  $('clearEdit').textContent=mode==='plan'?'清空路线':'清空画布';
  document.querySelector('.studio-tools').hidden=mode==='preview';
  $('studioHint').textContent=[
    draft.boundary?(draft.boundary.simulated?'模拟田界':'导入田界')+' · 净面积 '+fmt(draft.boundary.area)+' m²。可在边界内铺作物，统计按已铺网格计算。':'把素材拖入田格，或选好作物后，拖出矩形连续铺田。留白表示田外。',
    '按格心模拟扫行，行段两端保留采样点。点击添加、拖动调整。未校验车宽与转弯空间。',
    '拖动模型可旋转或调整俯角。高度与作物外观仅供示意。'
  ][k];
  updateStudio();
}
for(const m of modes)$(m+'Mode').onclick=()=>changeMode(m);
function previewModel(quick=false){
  const projection=renderTerrain($('previewCanvas'),draft,editView.yaw,editView.pitch,quick,
    draft.elevation?importedSurface(draft,draft.elevation):null);
  $('previewRoute').innerHTML=exclusions(draft,projection)+plannedPath(draft,projection);
}
orbit($('previewCanvas'),editView,previewModel);
$('resetPreview').onclick=()=>{editView.yaw=.32;editView.pitch=.49;previewModel();};

function updateStudio(){
  const {tiles,stops,width,height}=draft;
  const route=plan(draft);
  $('studioStats').innerHTML=`<b>${fmt(fieldArea(draft))} m²</b>　${tiles.filter(Boolean).length} 格　·　${stops.length} 个途经点　·　${fmt(route.meters)} m`;
  $('undoEdit').disabled=!undo.length;
  if(mode==='preview'){
    previewModel();
    $('cropAreas').innerHTML=cropNames.map((name,i)=>{
      const count=tiles.filter(n=>n===i).length;
      return count && i?`<div><i data-tile="${i}"></i>${name}<b>${fmt(count*width*height/96)} m²</b></div>`:'';
    }).join('');
    return;
  }
  squares.forEach((el,i)=>{
    el.dataset.tile=tiles[i];
    el.title=zone(i)+' · '+(tiles[i]?cropNames[tiles[i]]:'田外')+(draft.blocked.includes(i)?' · 禁行':'');
    el.setAttribute('aria-label',el.title);
  });
  const grid=(u,v)=>[u*1200,v*800];
  const border=draft.boundary?.rings.map(ring=>{
    const vertices=ring.map(([x,y])=>grid(x/width,y/height));
    return `<polyline class="measured" points="${vertices.join(' ')}"/>`;
  }).join('')||'';
  $('routeSketch').innerHTML=border+exclusions(draft,grid)+plannedPath(draft,grid,true);
  $('routeCoverage').textContent='途经 '+new Set(route.path).size+' / '+(tiles.filter(Boolean).length-draft.blocked.length)+' 格';
  $('waypointCount').textContent=stops.length;
  $('stops').innerHTML=stops.length?'':'尚未添加途经点';
  stops.forEach((i,k)=>{
    const item=document.createElement('button');
    item.innerHTML=`<b>${k+1}</b>${zone(i)} <span>${cropNames[tiles[i]]}</span>${icon('close')}`;
    item.title='移除途经点 '+(k+1);
    item.onclick=()=>record(tiles,stops.filter((_,j)=>j!==k));
    $('stops').append(item);
  });
}
function record(tiles,stops,blocked=draft.blocked.filter(i=>tiles[i])){
  studioError();
  if(!plan({...draft,tiles,stops,blocked}))return studioError('路线无法连通。请保留途经点，或先清空路线再划禁行区。');
  undo.push({tiles:draft.tiles,stops:draft.stops,blocked:draft.blocked});
  draft.tiles=tiles;
  draft.stops=stops;
  draft.blocked=blocked;
  updateStudio();
}
$('undoEdit').onclick=()=>{
  Object.assign(draft,undo.pop());
  studioError();
  updateStudio();
};
$('clearEdit').onclick=()=>record(mode==='plan'?draft.tiles:Array(96).fill(0),[]);
$('fillField').onclick=()=>record(draft.tiles.map((_,i)=>draft.boundary && !draft.boundary.tiles[i]?0:brush),draft.stops);
$('avoid').onclick=()=>{
  const mark=$('avoid').getAttribute('aria-pressed')==='false';
  $('avoid').setAttribute('aria-pressed',mark);
  studioError();
  $('studioHint').textContent=mark?'点按或框选田格标记禁行，再次点按可取消。禁行格仍计入种植面积。':
    '点击田格添加途经点，拖动编号调整。仅供模拟，不下发实车。';
};
$('autoPlan').onclick=()=>{
  if(!draft.tiles.some((v,i)=>v && !draft.blocked.includes(i)))return studioError('没有可通行田格，请先拼田或取消禁行。');
  const stops=autoStops(draft,$('rowDirection').value,Number($('sampleStep').value));
  if(!stops)return studioError('可通行田格无法全部连通，已保留原路线。请检查断开的田格或禁行区。');
  if($('avoid').getAttribute('aria-pressed')==='true')$('avoid').click();
  record(draft.tiles,stops);
  $('stops').scrollTop=0;
};
function rectangle(a,b){
  const cells=[];
  const start=Math.min(a%12,b%12),end=Math.max(a%12,b%12);
  for(let y=Math.floor(Math.min(a,b)/12);y<=Math.floor(Math.max(a,b)/12);y++){
    for(let x=start;x<=end;x++)cells.push(y*12+x);
  }
  return cells;
}
function applyEdit(first,last){
  if(mode==='paint'){
    const tiles=[...draft.tiles];
    const cells=rectangle(first,last).filter(i=>!draft.boundary || draft.boundary.tiles[i]);
    if(!cells.length)return studioError('这里在测绘范围外或触及禁区。');
    for(const i of cells)tiles[i]=brush;
    record(tiles,draft.stops);
  }else if(mode==='plan'){
    if($('avoid').getAttribute('aria-pressed')==='true'){
      const blocked=new Set(draft.blocked),erase=blocked.has(first);
      for(const i of rectangle(first,last)){
        if(erase)blocked.delete(i);
        else if(draft.tiles[i])blocked.add(i);
      }
      return record(draft.tiles,draft.stops.filter(i=>!blocked.has(i)),[...blocked]);
    }
    if(!draft.tiles[last])return studioError('请选择已经铺设的田格。');
    if(draft.blocked.includes(last))return studioError('这里已标记为禁行。');
    const stops=[...draft.stops];
    if(stops.includes(last))return studioError('途经点已存在。拖动编号可移动，也可以在列表中移除。');
    const k=stops.indexOf(first);
    if(k<0)stops.push(last);
    else stops[k]=last;
    record(draft.tiles,stops);
  }
}
// 同一套指针事件支持鼠标、触控笔与手机拖放。
function beginStroke(e,fromPalette){
  if(e.button!==0 || !e.isPrimary)return;
  const owner=e.currentTarget;
  const first=fromPalette?null:Number(e.target.dataset.cell);
  if(!fromPalette && !Number.isInteger(first))return;
  owner.setPointerCapture(e.pointerId);
  const ghost=$('dragTile');
  let hovered=[];
  function clear(){
    for(const i of hovered)squares[i].classList.remove('pending');
  }
  function move(event){
    const {clientX:x,clientY:y}=event;
    if(fromPalette){
      ghost.hidden=false;
      ghost.dataset.tile=brush;
      ghost.style.left=x+'px';ghost.style.top=y+'px';
    }
    const last=Number(document.elementFromPoint(x,y)?.dataset.cell);
    clear();
    const single=fromPalette || (mode==='plan' && $('avoid').getAttribute('aria-pressed')!=='true');
    hovered=Number.isInteger(last)?(single?[last]:rectangle(first,last)):[];
    for(const i of hovered)squares[i].classList.add('pending');
    return last;
  }
  if(!fromPalette)move(e);
  owner.onpointermove=move;
  owner.onpointerup=owner.onpointercancel=event=>{
    const last=move(event);
    clear();ghost.hidden=true;
    owner.onpointermove=owner.onpointerup=owner.onpointercancel=null;
    if(event.type==='pointerup' && Number.isInteger(last))applyEdit(first??last,last);
  };
}
board.onpointerdown=e=>beginStroke(e,false);
function buildPalette(){
  for(const i of [1,2,3,4,5,0]){
    const item=document.createElement('button');
    item.dataset.crop=i;
    item.innerHTML=(i?'<canvas width="180" height="102"></canvas>':icon('erase'))+cropNames[i];
    if(i)renderTerrain(item.querySelector('canvas'),{width:12,height:8,tiles:Array(96).fill(i)},.45,.6,true);
    item.onpointerdown=e=>{chooseBrush(i);beginStroke(e,true);};
    item.onclick=()=>chooseBrush(i);
    $('palette').append(item);
  }
}
$('saveField').onclick=async()=>{
  draft.name=$('modelName').value.trim();
  if(!draft.name)return studioError('请填写地块名称。');
  for(const id of ['modelWidth','modelHeight'])if(!$(id).reportValidity())return;
  if(!draft.tiles.some(Boolean))return studioError('请先铺设至少一个田格。');
  if([demoLayout,...book.fields].some(f=>f.id!==draft.id && f.name===draft.name))return studioError('已有同名地块，请换一个名称。');
  studio.inert=true;
  try{
    if(!activeField && survey && draft.survey===survey){
      await load(survey,config,draft,false,null);
      rememberConfig();
    }else await openField(draft);
    studio.close();
    notify(rehearsal?'地块和路线仅在本次演示中保留':'地块和路线已保存在本机浏览器');
  }catch(e){studioError(e.message);}
  finally{studio.inert=false;}
};
// Orthographic field model. The returned function projects the soil surface, not the canopy.
function renderTerrain(canvas,field,yaw=0.32,pitch=0.49,mini=false,surface=null){
  const ctx=canvas.getContext('2d'), {tiles,width,height}=field;
  const w=width/12, h=height/8, cs=Math.cos(yaw), sn=Math.sin(yaw);
  const up=Math.cos(pitch), down=Math.sin(pitch);
  const cells=[], a=[], b=[];
  const relief=surface && (surface.tint || surface.max>surface.min);
  const steps=relief?(mini?4:8):1;
  // 以局部米制坐标取高程。垂直夸张只影响显示，地表与上层路径共用同一投影。
  const level=(x,y)=>relief?(surface.z(x,y)-surface.min)*surface.exaggeration:0;
  const xy=(x,y)=>[cs*x-sn*y,(sn*x+cs*y)*down];
  tiles.forEach((type,i)=>{
    if(!type)return;
    const col=i%12,row=Math.floor(i/12),x=col*w,y=row*h;
    cells.push({type,i,col,row,x,y});
    const stride=relief?4:1;
    for(let j=0;j<=stride;j++)for(let k=0;k<=stride;k++){
      const X=x+w*j/stride,Y=y+h*k/stride;
      const [u,v]=xy(X,Y);
      a.push(u); b.push(v-level(X,Y)*up);
    }
  });
  if(!cells.length){
    for(const x of [0,width])for(const y of [0,height]){
      const [u,v]=xy(x,y);
      a.push(u); b.push(v);
    }
  }
  const left=Math.min(...a),top=Math.min(...b),dx=Math.max(...a)-left,dy=Math.max(...b)-top;
  const depth=Math.sqrt(cells.length*w*h)*.09*up;
  const scale=Math.min(1572/dx,640/(dy+depth)),side=depth*scale;
  const ox=836-(left+dx/2)*scale,oy=498-(top+(dy+depth)/2)*scale;
  function at(x,y,z=level(x,y)){
    const [u,v]=xy(x,y);
    return [ox+u*scale,oy+(v-z*up)*scale];
  }
  const project=(u,v)=>at(u*width,v*height);
  ctx.save();
  ctx.setTransform(canvas.width/1672,0,0,canvas.height/941,0,0);
  ctx.clearRect(0,0,1672,941);
  if(!cells.length){ctx.restore();return project;}
  // 点云与田地共用相机，点的高度不吸附到估计曲面。
  if(surface?.cloud){
    const points=surface.cloud,range=surface.max-surface.min||1;
    const colors=['#124544','#176055','#257869','#479175','#76a578','#a0b16a','#c8ac5d','#de914f'];
    ctx.globalAlpha=.82;
    for(let i=0;i<points.length;i+=3){
      const z=points[i+2]-surface.min,[x,y]=at(points[i],points[i+1],z);
      ctx.fillStyle=colors[Math.min(7,Math.max(0,Math.floor(z/range*7)))];
      ctx.fillRect(x-2.5,y-2.5,5,5);
    }
    ctx.restore();
    return project;
  }


  // The same seeds keep individual plants and soil particles stable while rotating.
  let seed=8217;
  function random(){seed=(Math.imul(seed,1664525)+1013904223)>>>0;return seed/4294967296;}
  function texture(W,H,draw){
    const image=document.createElement('canvas');
    image.width=W;image.height=H;
    draw(image.getContext('2d'));
    return image;
  }
  function oval(g,x,y,rx,ry,color,angle=0){
    g.fillStyle=color;g.beginPath();g.ellipse(x,y,rx,ry,angle,0,Math.PI*2);g.fill();
  }
  // 本机与单文件预览使用同一张无树示意图作为土层材质。解码期间每个画布只保留最后一次视角。
  if(!renderTerrain.photo){
    const photo=renderTerrain.photo=new Image();
    const src=getComputedStyle(document.documentElement).getPropertyValue('--field-image');
    const uri=src.match(/data:image\/webp;base64,[\w+/=]+/);
    photo.src=uri?uri[0]:'field.webp';
  }
  const photo=renderTerrain.photo;
  if(!photo.complete){
    ctx.restore();
    const queue=renderTerrain.queue ??= new Map();
    if(!queue.size)photo.onload=photo.onerror=()=>{
      for(const draw of queue.values())draw();
      queue.clear();
    };
    queue.set(canvas,()=>renderTerrain(canvas,field,yaw,pitch,mini,surface));
    return project;
  }
  // 把底图正面的斜截面展开成材质条。镜像延展后以地块坐标平铺，避免格与格之间断纹。
  const earth=renderTerrain.earth ??= texture(2560,112,g=>{
    if(!photo.naturalWidth){
      g.fillStyle='#553725';g.fillRect(0,0,2560,100);
      return;
    }
    g.transform(1,-.144,0,1,-46,-534);
    g.drawImage(photo,0,0,1672,941);
    g.resetTransform();
    // 直接打开源码 index.html 时浏览器可能禁止读取旁边文件的像素。
    if(photo.src.startsWith('file:')){
      g.clearRect(0,90,2560,22);
      g.clearRect(1280,0,1280,112);
    }else{
      const strip=g.getImageData(0,0,1280,112);
      for(let k=1280*70*4;k<strip.data.length;k+=4)
        strip.data[k+3]=(210-strip.data[k+2])*2.2;
      g.clearRect(0,0,2560,112);
      g.putImageData(strip,0,0);
    }
    g.translate(2560,0);g.scale(-1,1);
    g.drawImage(g.canvas,0,0);
  });
  const lit=renderTerrain.lit ??= texture(2560,112,g=>{
    g.drawImage(earth,0,0);
    g.globalCompositeOperation='lighter';
    g.globalAlpha=.65;g.drawImage(earth,0,0);
  });
  const darkPattern=ctx.createPattern(earth,'repeat-x'),lightPattern=ctx.createPattern(lit,'repeat-x');
  function wall(p,q,start,span){
    const dx=q[0]-p[0],dy=q[1]-p[1];
    if(Math.abs(dx)<.03)return;
    ctx.save();
    ctx.transform(dx/span,dy/span,0,side/96,p[0],p[1]);
    ctx.translate(-start,0);
    ctx.fillStyle=darkPattern;
    ctx.fillRect(start-.7,0,span+1.4,112);
    if(dx*dy<0){
      ctx.globalAlpha=Math.abs(dy)/Math.hypot(dx*down,dy);
      ctx.fillStyle=lightPattern;
      ctx.fillRect(start-.7,0,span+1.4,112);
    }
    ctx.restore();
  }
  const sx=sn>=0?1:-1,sy=cs>=0?1:-1;
  const tx=Math.min(1280,96*w*up/depth),ty=Math.min(1280,96*h*up/depth);
  cells.sort((a,b)=>sx*(a.col-b.col)+sy*(a.row-b.row));
  for(const {x,y,col,row,i} of cells){
    const X=x+(sx>0?w:0),Y=y+(sy>0?h:0);
    for(let k=0;k<steps;k++){
      const l=k/steps,r=(k+1)/steps;
      if(col+sx<0||col+sx>=12||!tiles[i+sx])wall(at(X,y+l*h),at(X,y+r*h),(row+l)*ty,ty/steps);
      if(row+sy<0||row+sy>=8||!tiles[i+12*sy])wall(at(x+l*w,Y),at(x+r*w,Y),(col+l)*tx,tx/steps);
    }
  }

  // 周期性垄沟叠加固定的土粒，单独一格放大后仍有细节。
  function furrows(g){
    seed=11939;
    const pixels=g.createImageData(512,512);
    for(let y=0;y<512;y++){
      const shift=Math.sin(y*Math.PI/64)*1.8+Math.sin(y*Math.PI/16)*.5;
      for(let x=0;x<512;x++){
        const angle=(x+shift+random()*3)*Math.PI/32;
        const tone=98+37*Math.cos(angle)-16*Math.cos(2*angle+.82)+(random()-.5)*68;
        const k=4*(y*512+x);
        pixels.data[k]=tone; pixels.data[k+1]=tone*.64; pixels.data[k+2]=tone*.38; pixels.data[k+3]=255;
      }
    }
    g.putImageData(pixels,0,0);
    for(let i=0;i<5800;i++){
      const x=random()*512,y=random()*512,r=1+Math.pow(random(),6)*4.6;
      oval(g,x+r*.35,y+r*.6,r*1.2,r,'#17090377');
      oval(g,x,y,r,r*.9,random()<.3?'#bd875776':'#38201599',random());
      oval(g,x-r*.3,y-r*.45,r*.65,r*.33,'#f6c18272',-.38);
    }
  }

  // Sunlit heads, narrow rice blades, arching maize and broad rosette leaves.
  function plant(g,type){
    g.translate(48,90);
    oval(g,-4,1,25,18*down,'#1a190c55');oval(g,-2,0,17,12*down,'#10140087');
    const wheat=type===1,rice=type===2,corn=type===3;
    const colors=[null,['#8f5317','#d58a1b','#ffbd3a','#ffe69b'],
      ['#365315','#71991c','#b0cc32','#dcec68'],['#163909','#347012','#79b321','#bbd94c'],
      ['#0c3525','#1c5e37','#488b46','#9bc957']][type];
    const count=wheat?19:rice?17:corn?11:16;
    for(let i=0;i<count;i++){
      const f=i/count,angle=2.4*i+random()*.6,r=(.78+.36*random())*(wheat?20:rice?22:corn?31-12*f:33-26*f);
      const x=Math.cos(angle)*r;
      const y=Math.sin(angle)*r*down-up*(wheat?47+random()*22:rice?17+random()*18:corn?9+40*f:5+16*f);
      const start=corn?-30*f*up:0,bend=(corn?22:rice?11:9)*up;
      const size=wheat?2.3:rice?3:corn?6.8:13-6*f;
      const len=Math.hypot(x,y-start)||1,px=(y-start)*size/len,py=-x*size/len;
      const mx=x*.64,my=(y+start)*.5-bend;
      g.beginPath();g.moveTo(0,start);
      g.quadraticCurveTo(mx+px,my+py,x,y);
      g.quadraticCurveTo(mx-px,my-py,0,start);
      g.fillStyle=colors[Math.min(2,Math.floor(f*2+random()))];g.fill();
      g.beginPath();g.moveTo(0,start);g.quadraticCurveTo(mx,my,x,y);
      g.quadraticCurveTo(mx+px,my+py,0,start);
      g.fillStyle=x<0?'#f3ff913e':'#071c0b42';g.fill();
      if(wheat)oval(g,x,y,1.9,5.4,colors[i%3?2:3],x*.024);
      else{
        g.beginPath();g.moveTo(mx*.62,(start+my)*.5);g.lineTo(x,y);
        g.strokeStyle=colors[3];g.lineWidth=rice?1:.7;g.stroke();
      }
    }
  }
  const key=Math.round(pitch*16);
  if(renderTerrain.sprites?.key!==key)renderTerrain.sprites={key};
  const sprites=renderTerrain.sprites,plants=[];
  // 将同一田格细分成共用高程节点的曲面小片，地表纹理沿两个切向量贴合。
  const material=relief&&!surface.tint?texture(256,256,()=>{}).getContext('2d'):ctx;
  const contours=surface?.tint?new Path2D():null;
  const extent=relief?(surface.max-surface.min)*surface.exaggeration:0;
  function drape(x,y){
    const du=w/steps,dv=h/steps,size=256/steps;
    const heights=Array.from({length:steps+1},(_,j)=>
      Array.from({length:steps+1},(_,i)=>level(x+i*du,y+j*dv)));
    for(let j=0;j<steps;j++)for(let i=0;i<steps;i++){
      const a=heights[j][i],b=heights[j][i+1],c=heights[j+1][i],d=heights[j+1][i+1];
      const gx=(b+d-a-c)*.5,gy=(c+d-a-b)*.5,mean=(a+b+c+d)*.25;
      const pos=at(x+(i+.5)*du,y+(j+.5)*dv,mean);
      const shade=Math.min(.32,Math.max(-.17,(gy/dv-gx/du)*.45));
      ctx.save();
      ctx.transform(cs*du*scale,(sn*down*du-up*gx)*scale,-sn*dv*scale,(cs*down*dv-up*gy)*scale,...pos);
      const pad=Math.min(.22,.75/Math.max(.1,Math.min(du,dv)*scale));
      const h=.5+pad;
      if(surface.tint){
        const norm=gx*gx+gy*gy;
        if(norm>1e-12){
          const a=-mean/norm,b=(extent-mean)/norm;
          const fill=ctx.createLinearGradient(a*gx,a*gy,b*gx,b*gy);
          fill.addColorStop(0,'#2f7567');fill.addColorStop(.33,'#7db593');
          fill.addColorStop(.67,'#c4d8a1');fill.addColorStop(1,'#ffedb4');
          ctx.fillStyle=fill;
        }else ctx.fillStyle='#7db593';
        ctx.fillRect(-h,-h,2*h,2*h);
        // 利用相邻小片共用的边插值，绘制 12 个等间距高程带的分界。
        if(extent>0 && !mini){
          const gap=extent/12,high=Math.max(a,b,c,d);
          for(let z=(Math.floor(Math.min(a,b,c,d)/gap)+1)*gap;z<=high;z+=gap){
            const cut=[];
            if((a<z)!==(b<z))cut.push([(z-a)/(b-a),0]);
            if((b<z)!==(d<z))cut.push([1,(z-b)/(d-b)]);
            if((c<z)!==(d<z))cut.push([(z-c)/(d-c),1]);
            if((a<z)!==(c<z))cut.push([0,(z-a)/(c-a)]);
            cut.forEach(([u,v],k)=>{
              const point=at(x+(i+u)*du,y+(j+v)*dv,z);
              if(k%2)contours.lineTo(...point);
              else contours.moveTo(...point);
            });
          }
        }
      }else{
        ctx.drawImage(material.canvas,i*size,j*size,size,size,-h,-h,2*h,2*h);
        ctx.fillStyle=shade>0?'#0c2723':'#ffefc3';
        ctx.globalAlpha=Math.abs(shade);ctx.fillRect(-h,-h,2*h,2*h);
      }
      ctx.restore();
    }
  }
  // 以地块面积决定植株密度，拖动时只改变投影，避免换行闪烁。
  const unit=Math.max(Math.max(w,h)/8,Math.sqrt(cells.length*w*h)/49)*(mini && canvas.width<512?1.7:1);
  for(const {x,y,type,i} of cells){
    seed=11939+2957*i;
    const n=Math.max(1,Math.round(w*[0,8,7,4,5,4][type]/(5*unit)));
    const m=Math.max(1,Math.round(h*[0,14,11,6,5,4][type]/(5*unit)));
    const u=w/n,v=h/m;
    if(surface?.tint){drape(x,y);continue;}
    if(relief){
      material.setTransform(256/w,0,0,256/h,0,0);
    }else{
      ctx.save();ctx.transform(cs*scale,sn*down*scale,-sn*scale,cs*down*scale,...at(x,y));
    }
    material.fillStyle=['','#936321','#607020','#3e5213','#2f4927','#724522'][type];
    const bleed=relief?0:.55/scale;
    material.fillRect(-bleed,-bleed,w+2*bleed,h+2*bleed);
    if(type===5){
      const ground=renderTerrain.ground ??= texture(512,512,furrows);
      material.drawImage(ground,-bleed,-bleed,w+2*bleed,h+2*bleed);
    }else{
      material.globalAlpha=.27;
      material.drawImage(earth,i%12*97,14,234,54,0,0,w,h);
      material.globalAlpha=1;
      for(let j=0;j<n;j++){
        material.fillStyle='#2416085e';material.fillRect((j+.02)*u,0,.22*u,h);
        material.fillStyle='#a8ad3530';material.fillRect((j+.26)*u,0,.27*u,h);
      }
    }
    if(relief)drape(x,y);
    else ctx.restore();
    if(type===5)continue;
    for(let j=0;j<n;j++){
      for(let k=0;k<m;k++){
        const pos=at(x+(j+.43+random()*.14)*u,y+(k+.35+random()*.3)*v);
        const size=Math.min(u*scale,86)*(.93+random()*.23)/51;
        plants.push({pos,size,type,index:Math.floor(random()*8)});
      }
    }
  }
  if(contours){
    ctx.lineWidth=1.5;ctx.lineCap='round';ctx.strokeStyle='#fffce998';ctx.stroke(contours);
  }
  plants.sort((a,b)=>a.pos[1]-b.pos[1]);
  for(const {pos:[x,y],size,type,index} of plants){
    const id=type*10+index;
    seed=18717*id;
    const image=sprites[id] ??= texture(96,128,g=>plant(g,type));
    ctx.drawImage(image,x-48*size,y-90*size,96*size,128*size);
  }
  ctx.restore();
  return project;
}

// 正交投影。车体坐标为前、右、上，车辆按画面放大，行程按模拟轮径换算。
function drawRover(ctx,x,y,size,heading,pitch,roll,tilt,travel,probe){
  const cos=Math.cos,sin=Math.sin,cs=cos(heading),sn=sin(heading),up=cos(pitch),down=sin(pitch);
  function axis(a,b,c){
    const v=sn*a+cs*b;
    return [cs*a-sn*b,v*down-c*up,v*up+c*down];
  }
  const X=axis(cos(tilt),0,sin(tilt)),Y=axis(-sin(roll)*sin(tilt),cos(roll),sin(roll)*cos(tilt));
  const Z=axis(-cos(roll)*sin(tilt),-sin(roll),cos(roll)*cos(tilt));
  const front=X[2]>=0?1:-1,side=Y[2]>=0?1:-1;
  const at=(u,v,z)=>[u*X[0]+v*Y[0]+z*Z[0],u*X[1]+v*Y[1]+z*Z[1]];
  ctx.save();
  ctx.translate(x,y);
  ctx.scale(size/100,size/100);
  ctx.lineJoin='round';
  function face(color,points){
    ctx.fillStyle=ctx.strokeStyle=color;
    ctx.beginPath();
    for(const p of points)ctx.lineTo(...p);
    ctx.closePath();
    ctx.fill();
    ctx.lineWidth=.45;
    ctx.stroke();
  }
  function disk(color,center,r,U=X,V=Y){
    ctx.save();
    ctx.transform(...U.slice(0,2),...V.slice(0,2),...at(...center));
    ctx.fillStyle=color;
    ctx.beginPath();ctx.arc(0,0,r,0,2*Math.PI);ctx.fill();
    ctx.restore();
  }
  function box(u,v,z,l,w,h,top,end,flank,cut=0){
    const a=u-l/2,b=u+l/2,c=v-w/2,d=v+w/2;
    const ring=cut?[[a+cut,c],[b-cut,c],[b,c+cut],[b,d-cut],[b-cut,d],[a+cut,d],[a,d-cut],[a,c+cut]]:
      [[a,c],[b,c],[b,d],[a,d]];
    for(let i=0;i<ring.length;i++){
      const p=ring[i],q=ring[(i+1)%ring.length],du=q[0]-p[0],dv=q[1]-p[1];
      if(dv*X[2]-du*Y[2]<=0)continue;
      face(!du?end:!dv?flank:dv>0?flank:end,[at(...p,z),at(...q,z),at(...q,z+h),at(...p,z+h)]);
    }
    if(Z[2]>0)face(top,ring.map(p=>at(...p,z+h)));
  }
  function wheel(u,s){
    const v=s*34,R=17,step=Math.PI/10;
    // 胎面绕横轴转动，两侧轮毂只画朝向观察者的一面。
    for(let k=0;k<20;k++){
      const a=k*step-travel/.08;
      if(cos(a)*X[2]+sin(a)*Z[2]<-.06)continue;
      const p=(da,d,r)=>at(u+r*cos(a+da),v+d,R+r*sin(a+da));
      const light=sin(a);
      face('#101b1c',[p(-.17,-9,R),p(-.17,9,R),p(.17,9,R),p(.17,-9,R)]);
      face(light>.72?'#51595b':light>.18?'#303a3c':'#20292a',
        [p(-.1,-9,R),p(-.04,0,R),p(-.1,9,R),p(.07,9,R),p(.13,0,R),p(.07,-9,R)]);
    }
    for(const [r,color] of [[17,'#121a1c'],[12,'#434b4c'],[10,'#131f22'],[8,'#d5dcd8'],[5,'#394543'],[3,'#f49b4f']])
      disk(color,[u,v+9*side,R],r,X,Z);
  }
  function axle(s){
    for(const f of [-front,front])wheel(30*f,s);
  }
  function sampler(){
    // 活塞下探时在地面留下接触标记。
    const tip=16*(1-probe);
    if(probe)disk('rgba(255,169,66,'+probe*.6+')',[56,0,0],8);
    box(56,0,tip,3,3,25-tip,'#ffffff','#dfe9df','#c2d4ce');
    box(56,0,tip+3,6,6,5,'#ffbd69','#f69a40','#d66624');
    box(49,0,22,15,11,7,'#697c77','#19312e','#29413d');
    box(56,0,24,11,12,15,'#ffd097','#e36a26','#fc9843',2);
    box(56,0,39,8,8,3,'#f3f4df','#435252','#324542');
  }
  ctx.save();
  ctx.transform(...X.slice(0,2),...Y.slice(0,2),...at(1,3,0));
  ctx.scale(1,.88);
  const shadow=ctx.createRadialGradient(0,0,8,0,0,65);
  shadow.addColorStop(0,'#0d171bec');
  shadow.addColorStop(.65,'#0e212481');
  shadow.addColorStop(1,'#13242400');
  ctx.fillStyle=shadow;
  ctx.fillRect(-65,-65,130,130);
  ctx.restore();
  for(const f of [-1,1])for(const s of [-1,1])disk('#0b191c88',[30*f,34*s,0],14);
  if(front<0)sampler();
  axle(-side);
  box(0,0,11,86,48,13,'#49514d','#1b282b','#283836',5);
  box(0,0,23,94,53,8,'#407766','#12322e','#14564b',6);
  for(const s of [-1,1]){
    const u=front*47.5;
    face(front>0?'#ffffca':'#ff6843',[at(u,s*9,26),at(u,s*19,26),at(u,s*19,29),at(u,s*9,29)]);
  }
  axle(side);
  box(0,0,31,92,56,5,'#e8eddf','#c8d0c1','#c0cdc7',6);
  box(0,0,36,84,50,4,'#fffdf0','#eeeadd','#dae1d7',6);
  box(2,0,40,55,37,4,'#175b50','#173833','#16443b',6);
  for(const u of [6,11,16,21])box(u,0,44,2,23,1,'#50897b','#203835','#122723');
  // 扫描模块，夹层玻璃与暖白顶盖。
  const mast=(z,r,color)=>disk(color,[-12,0,z],r);
  for(let i=44;i<=58;i++)mast(i,i<48?13:11,i<48?'#0c2826':i===51?'#ff9639':i<55?'#213330':'#c7d1c5');
  mast(59,11,'#ffffef');
  mast(59.1,5,'#e0e6db');
  if(front>0)sampler();
  ctx.restore();
}

// 文件只在本机解析，逐点交给网格统计。PLY 按属性声明计算字节偏移，不假定前三列是坐标。
function readCloud(buffer,extension,accept){
  if(buffer.byteLength>24*1024*1024)throw Error('点云超过 24 MB，请先裁剪或降采样。');
  if(!['xyz','txt','csv','ply'].includes(extension))throw Error('请选择 XYZ、TXT、CSV 或 PLY 点云。');
  const limit=500000,ply=extension==='ply',decoder=new TextDecoder();
  const axes=['x','y','z'];
  let offset=0,expected=0,columns=0,indices=[0,1,2];
  if(ply){
    // 只在前 64 KiB 找头部结束行。按字节定位，注释中的中文不影响二进制起点。
    const prefix=new Uint8Array(buffer,0,Math.min(buffer.byteLength,65536));
    const header=[];
    while(offset<prefix.length){
      const end=prefix.indexOf(10,offset);
      if(end<0)break;
      const line=decoder.decode(prefix.subarray(offset,end)).trim();
      offset=end+1;
      if(line && !/^(comment|obj_info)\b/.test(line))header.push(line);
      if(line==='end_header')break;
    }
    if(header[0]!=='ply' || header.pop()!=='end_header')throw Error('PLY 头部不完整或超过 64 KB。');
    const binary=header[1]==='format binary_little_endian 1.0';
    if(!binary && header[1]!=='format ascii 1.0')throw Error('仅支持 PLY 1.0 文本和小端二进制。');
    expected=Number(/^element\s+vertex\s+(\d+)$/.exec(header[2])?.[1]);
    if(!expected || expected>limit)throw Error('PLY 首个元素必须是 vertex，顶点数为 1 至 50 万。');
    const types={char:'Int8',uchar:'Uint8',short:'Int16',ushort:'Uint16',int:'Int32',uint:'Uint32',float:'Float32',double:'Float64',
      int8:'Int8',uint8:'Uint8',int16:'Int16',uint16:'Uint16',int32:'Int32',uint32:'Uint32',float32:'Float32',float64:'Float64'};
    const props=new Map();
    let stride=0;
    for(let i=3;i<header.length;i++){
      const line=header[i];
      if(/^element\s+face\s+0$/.test(line) && (i===header.length-1 ||
          (i===header.length-2 && /^property\s+list\s+\w+\s+\w+\s+\w+$/.test(header[i+1]))))break;
      const [kind,type,name,extra]=line.toLowerCase().split(/\s+/);
      if(kind!=='property' || !Object.hasOwn(types,type) || !name || extra || props.has(name))
        throw Error('请导出仅含顶点的 PLY 点云，检查属性类型和重复列名。');
      const scalar=types[type];
      props.set(name,{column:props.size,offset:stride,getter:'get'+scalar});
      stride+=Number(scalar.match(/\d+/)[0])/8;
    }
    const xyz=axes.map(k=>props.get(k));
    if(xyz.some(p=>!p))throw Error('PLY 缺少 x、y 或 z 坐标。');
    if(binary){
      if(buffer.byteLength-offset!==expected*stride)throw Error('PLY 二进制长度与顶点声明不符，请检查文件是否截断。');
      const view=new DataView(buffer,offset);
      const value=(start,p)=>view[p.getter](start+p.offset,true);
      for(let start=0;start<view.byteLength;start+=stride){
        const x=value(start,xyz[0]),y=value(start,xyz[1]),z=value(start,xyz[2]);
        if(!Number.isFinite(x)||!Number.isFinite(y)||!Number.isFinite(z))throw Error('PLY 含无效坐标。');
        accept(x,y,z);
      }
      return expected;
    }
    columns=props.size;
    indices=xyz.map(p=>p.column);
  }
  // 不预先 split 整个文件，避免大量空行或长行产生无界数组。
  const text=decoder.decode(new Uint8Array(buffer,offset));
  const numeric=/^[-+]?(?:\d+\.?\d*|\.\d+)(?:e[-+]?\d+)?$/i;
  let count=0,lineNo=0;
  for(let start=0,end;start<text.length;start=end+1){
    lineNo++;
    end=text.indexOf('\n',start);
    if(end<0)end=text.length;
    if(end-start>4096)throw Error('第 '+lineNo+' 行过长，请按每行一个点导出。');
    const row=text.slice(start,end).trim();
    if(!row || (!ply && /^(#|\/\/)/.test(row)))continue;
    const fields=!ply && row.includes(',')?row.split(',').map(v=>v.trim()):row.split(/\s+/);
    if(!columns){
      columns=fields.length;
      if(axes.every((k,i)=>fields[i]?.toLowerCase()===k))continue;
    }
    if(columns<3 || fields.length!==columns || fields.some(v=>!numeric.test(v)||!Number.isFinite(Number(v))))
      throw Error('点云数据第 '+lineNo+' 行列数或数值无效，请检查 x、y、z。');
    if(++count>limit)throw Error('点云最多 50 万点，请先降采样。');
    if(ply && count>expected)throw Error('PLY 顶点数超过声明。');
    accept(Number(fields[indices[0]]),Number(fields[indices[1]]),Number(fields[indices[2]]));
  }
  if(ply && count!==expected)throw Error('PLY 顶点数不足，请检查文件是否截断。');
  if(!count)throw Error('点云中没有可读取的坐标。');
  return count;
}

// 模拟数据和真实文件走相同的文件读取与估算路径，真值仅用于离线回归。
function exampleGround(u,v){
  return 1.2+.48*u+.55*Math.sin(2*Math.PI*u)*Math.sin(Math.PI*v)
    +.38*Math.exp(-((u-.58)**2+(v-.32)**2)/.016);
}
function exampleCloud(field){
  let seed=421;
  const rand=()=>(seed=(Math.imul(1664525,seed)+1013904223)>>>0)/4294967296;
  const rows=['# aqua simulated xyz'];
  for(let i=0;i<32000;i++){
    const u=rand(),v=rand();
    // 刻意留下一个小漏扫区，另外加入高于地面的作物和少量低异常点。
    if(((u-.42)*48)**2+((v-.56)*32)**2<3.3)continue;
    const kind=rand(),dz=kind<.01?-.5-rand():kind<.27?.25+.85*rand():0;
    const z=exampleGround(u,v)+dz+.025*(rand()+rand()-1);
    rows.push([+(field.width*u).toFixed(7),+(field.height*v).toFixed(7),z.toFixed(5)].join(' '));
  }
  return rows.join('\n')+'\n';
}

function cloudGrid(buffer,extension,field){
  const {width,height,tiles}=field,points=[];
  const total=readCloud(buffer,extension,(x,y,z)=>{
    if(x<0 || x>width || y<0 || y>height || !inside(field,{x,y}))return;
    if(Math.abs(z)>100000)throw Error('高程异常，请检查 z 的单位是否为米。');
    points.push(x,y,z);
  });
  const used=points.length/3;
  if(!used)throw Error('田内没有扫描点。请核对原点、坐标轴和米制单位。');
  // 田格细分 1–4 倍。按田内点数选密度，边界和空白区域由同一份田格掩膜定义。
  const k=Math.max(1,Math.min(4,Math.floor(Math.sqrt(used/(15*tiles.filter(Boolean).length)))));
  const nx=12*k+1,ny=8*k+1;
  const xs=Array.from({length:nx},(_,i)=>width*i/(nx-1));
  const ys=Array.from({length:ny},(_,i)=>height*i/(ny-1));
  const bins=Array(nx*ny).fill(null);
  tiles.forEach((tile,i)=>{
    if(tile)for(let y=0;y<=k;y++)for(let x=0;x<=k;x++){
      bins[(Math.floor(i/12)*k+y)*nx+i%12*k+x]=[];
    }
  });
  const preview=[],stride=Math.ceil(used/22000);
  for(let i=0;i<points.length;i+=3){
    const x=points[i],y=points[i+1],z=points[i+2];
    const col=Math.round(x/width*(nx-1)),row=Math.round(y/height*(ny-1));
    bins[row*nx+col].push(z);
    if(i/3%stride===0)preview.push(x,y,z);
  }
  // 斜边田的边缘田格可能有一部分落在轮廓外，不把田外角当作漏扫。
  if(field.boundary)bins.forEach((bin,i)=>{
    if(bin && !inside(field,{x:xs[i%nx],y:ys[Math.floor(i/nx)]}))bins[i]=null;
  });
  // 每个节点取邻近点的低分位，减轻作物高点和单个低噪点的影响。
  const values=bins.map(bin=>{
    if(!bin || bin.length<3)return null;
    bin.sort((a,b)=>a-b);
    return bin[Math.floor(bin.length/3)];
  });
  function neighbors(i,radius,data){
    const a=i%nx,b=Math.floor(i/nx),near=[];
    for(let y=Math.max(0,b-radius);y<=Math.min(ny-1,b+radius);y++){
      for(let x=Math.max(0,a-radius);x<=Math.min(nx-1,a+radius);x++){
        const j=y*nx+x;
        if(j!==i && data[j]!=null)near.push({z:data[j],d2:(xs[a]-xs[x])**2+(ys[b]-ys[y])**2});
      }
    }
    return near;
  }
  const median=a=>a.sort((x,y)=>x-y)[Math.floor(a.length/2)];
  const ground=values.map((z,i)=>{
    if(z===null)return null;
    const around=neighbors(i,1,values).map(p=>p.z);
    if(around.length<3)return z;
    const mid=median(around),spread=median(around.map(h=>Math.abs(h-mid)));
    return Math.abs(z-mid)>Math.max(.10,5*spread)?null:z;
  });
  const nodes=bins.filter(Boolean).length,filled=[];
  const observed=ground.filter(z=>z!==null).length;
  if(!nodes)throw Error('田内没有可用网格节点，请检查田界。');
  if(observed<.85*nodes)throw Error('田内覆盖仅 '+(100*observed/nodes).toFixed(1)+'%，至少需要 85%。请补扫或核对田地尺寸与坐标。');
  // 小孔只从附近实测支持的节点取反距离平方加权值，补出的值不参与下一轮。
  for(let i=0;i<ground.length;i++){
    if(!bins[i] || ground[i]!==null)continue;
    const near=neighbors(i,2,ground);
    if(near.length<3)throw Error('存在连续漏扫区，无法可靠补点。请补扫后重新导入。');
    // 对相对高度加权，在等高面上精确保留高程基准。
    const base=near[0].z;
    values[i]=base+near.reduce((sum,p)=>sum+(p.z-base)/p.d2,0)/near.reduce((sum,p)=>sum+1/p.d2,0);
    filled.push(i);
  }
  // 旧格式为矩形。田外节点仅用最近的边界高度延拓，不参与田内统计和绘制。
  for(let i=0;i<bins.length;i++){
    if(bins[i])continue;
    let best=Infinity;
    for(let j=0;j<bins.length;j++)if(bins[j]){
      const d2=(xs[i%nx]-xs[j%nx])**2+(ys[Math.floor(i/nx)]-ys[Math.floor(j/nx)])**2;
      if(d2<best){best=d2;values[i]=values[j];}
    }
  }
  const simulated=extension==='xyz' && new TextDecoder().decode(buffer.slice(0,20))==='# aqua simulated xyz';
  return {grid:{xs,ys,values,scan:{total,used,nodes,filled,simulated}},preview};
}

function gridCSV(grid){
  const {xs,ys,values}=grid;
  return 'x,y,z\n'+values.map((z,i)=>[xs[i%xs.length],ys[Math.floor(i/xs.length)],z].join(',')).join('\n')+'\n';
}

// 规则网格允许行列间距不同，按 y 行、x 列存储。边界 CSV 与高程 CSV 分开解析。
function parseElevation(csv,field){
  const lines=csv.trim().split(/\r?\n/);
  if(!/^x\s*,\s*y\s*,\s*z$/i.test(lines[0]))throw Error('高程文件首行应为 x,y,z，单位均为米。');
  const points=new Map(),cols=new Set(),rows=new Set();
  for(let i=1;i<lines.length;i++){
    if(!lines[i].trim())continue;
    if(points.size===4096)throw Error('高程网格最多 4096 点，请先降采样。');
    const cells=lines[i].split(',').map(s=>s.trim());
    if(cells.length!==3 || cells.some(s=>!/^[-+]?(?:\d+\.?\d*|\.\d+)(?:e[-+]?\d+)?$/i.test(s) || !Number.isFinite(Number(s))))
      throw Error('第 '+(i+1)+' 行需要 x,y,z 三个数字，请用英文逗号隔开。');
    const [x,y,z]=cells.map(Number),key=x+','+y;
    if(points.has(key))throw Error('第 '+(i+1)+' 行坐标重复，请每个位置只留一个高程值。');
    points.set(key,z);cols.add(x);rows.add(y);
  }
  if(cols.size<2 || rows.size<2)throw Error('高程网格至少需 2 行 × 2 列，包含地块画布四角。');
  if(cols.size*rows.size!==points.size)throw Error('网格缺点，请补齐每一行和每一列的交点。');
  const xs=[...cols].sort((a,b)=>a-b),ys=[...rows].sort((a,b)=>a-b);
  const grid={xs,ys,values:ys.flatMap(y=>xs.map(x=>points.get(x+','+y)))};
  importedSurface(field,grid);
  return grid;
}

function importedSurface(field,grid){
  const {xs,ys,values}=grid;
  const axis=(a,n)=>a.length>=2 && a[0]===0 && Math.abs(a.at(-1)-n)<1e-8 &&
    a.every((v,i)=>Number.isFinite(v) && (!i || v>a[i-1]));
  if(!axis(xs,field.width)||!axis(ys,field.height))
    throw Error('网格需从 (0,0) 覆盖至 ('+field.width+','+field.height+') 米，请核对坐标或下载本田示例。');
  if(values.length!==xs.length*ys.length || values.length>4096 || !values.every(Number.isFinite))
    throw Error('请检查高程网格的点数和读数。');
  const min=Math.min(...values),max=Math.max(...values);
  if(min< -100000 || max>100000 || (max>min && max-min<1e-9))
    throw Error('高程范围异常，请检查 z 的单位和小数位。');
  // 双线性插值。边缘外的轻微偏移使用最近的边值。
  function locate(a,v){
    let i=0,j=a.length-1;
    while(j-i>1){
      const k=(i+j)>>1;
      if(a[k]<=v)i=k;else j=k;
    }
    return [i,Math.min(1,Math.max(0,(v-a[i])/(a[j]-a[i])))];
  }
  function z(x,y){
    const [i,u]=locate(xs,x),[j,v]=locate(ys,y),k=j*xs.length+i;
    const row=t=>values[t]+(values[t+1]-values[t])*u;
    const top=row(k);
    return top+(row(k+xs.length)-top)*v;
  }
  return {z,min,max,tint:false,exaggeration:1};
}

function elevationExample(field){
  const lines=['x,y,z'];
  for(let j=0;j<=8;j++)for(let i=0;i<=12;i++){
    const u=i/12,v=j/8;
    const z=Math.min(1,field.width/40,field.height/40)*(.3*u+.45*Math.sin(2*Math.PI*u)*Math.sin(Math.PI*v));
    lines.push([+(field.width*u).toFixed(9),+(field.height*v).toFixed(9),+z.toFixed(6)].join(','));
  }
  return lines.join('\n')+'\n';
}

// 2.5D 模拟高程。坐标以田块左上为原点，所有物理量用米计算，夸张倍率只参与显示。
function makeSurface(field,kind,limit=demoSpan){
  if(kind==='imported')return importedSurface(field,field.elevation);
  const {width,height,tiles}=field;
  const span=Math.min(width,height,limit);
  const bump=(x,y)=>Math.exp(-x*x-y*y);
  function z(x,y){
    if(kind==='flat')return 0;
    const u=x/width,v=y/height;
    if(kind==='ridge')return span*(.075*bump((u-.66+.16*v)*5,(v-.5)*1.6)+.03*v+.008*Math.sin(9*u+4*v));
    return span*(.052*bump((u-.27)*4.2,(v-.34)*3.3)+.036*bump((u-.79)*4,(v-.65)*4)
      -.018*bump((u-.5)*5,(v-.72)*3.8)+.006*Math.sin(12*u+4*v));
  }
  let min=Infinity,max=-Infinity;
  tiles.forEach((type,i)=>{
    if(!type)return;
    for(let a=0;a<=6;a++)for(let b=0;b<=6;b++){
      const h=z((i%12+a/6)*width/12,(Math.floor(i/12)+b/6)*height/8);
      min=Math.min(min,h);max=Math.max(max,h);
    }
  });
  return {z,min,max,exaggeration:kind==='flat'?1:3,tint:false};
}

// 只在任务加载时计算。中途经过一个未来采样点，不等于已按顺序在此停车。
function missionCourse(field,surface,cells=null){
  const route=cells?{path:cells}:plan(field);
  if(!route?.path.length)throw Error('路线不连通，请在地块设计里检查途经点和禁行区。');
  const path=route.path.map(cell=>{
    const x=(cell%12+.5)*field.width/12,y=(Math.floor(cell/12)+.5)*field.height/8;
    return {x,y,z:surface.z(x,y),cell};
  });
  const legs=[],stations=[],trace=[{...path[0],distance:0}];
  let duration=0,meters=0,heading;
  function add(phase,a,b,angle,seconds,length){
    legs.push({phase,a,b,angle,heading,start:duration,seconds,length,distance:meters,count:stations.length});
    duration+=seconds;
    meters+=length;
  }
  for(let i=0;i<path.length;i++){
    const a=path[i],b=path[i+1];
    const next=b?Math.atan2(b.y-a.y,b.x-a.x):heading??0;
    heading??=next;
    if(a.cell===field.stops[stations.length]){
      add('sampling',a,a,0,5,0);
      stations.push({...a,time:duration,distance:meters});
    }
    if(!b)break;
    const turn=Math.atan2(Math.sin(next-heading),Math.cos(next-heading));
    if(Math.abs(turn)>.001)add('turning',a,a,turn,Math.abs(turn)*1.3,0);
    heading=next;
    // 地表距离决定行驶时间，0.8 m/s 和原地转向为模拟参数。
    for(let k=1;k<=6;k++){
      const p=trace.at(-1),x=a.x+(b.x-a.x)*k/6,y=a.y+(b.y-a.y)*k/6;
      const z=cells?a.z+(b.z-a.z)*k/6:surface.z(x,y);
      const length=Math.hypot(x-p.x,y-p.y,z-p.z);
      const q={x,y,z,distance:meters+length};
      add('moving',p,q,0,length/.8,length);
      trace.push(q);
    }
  }
  return {path,trace,legs,stations,meters,duration,surface};
}

// 模拟器输出位姿和采样进度。视图只消费这一帧，回放不触发设备操作。
function missionFrame(course,elapsed){
  const {legs,duration,stations,surface}=course;
  const t=Math.min(duration,Math.max(0,elapsed));
  let lo=0,hi=legs.length-1;
  while(lo<hi){
    const mid=(lo+hi)>>1;
    if(legs[mid+1].start<=t)lo=mid+1;
    else hi=mid;
  }
  const l=legs[lo],f=Math.min(1,(t-l.start)/l.seconds);
  const x=l.a.x+(l.b.x-l.a.x)*f,y=l.a.y+(l.b.y-l.a.y)*f;
  const heading=l.heading+l.angle*f*f*(3-2*f);
  const done=t>=duration;
  return {phase:done?'done':l.phase,elapsed:t,x,y,z:surface.z(x,y),heading,
    distance:l.distance+f*l.length,count:done?stations.length:l.count,
    probe:l.phase==='sampling'&&!done?Math.min(1,f*3,(1-f)*3):0};
}


function setupMissions(){
  const key='aqua.missions.v1',names={flat:'平地',rolling:'缓丘',ridge:'山脊',imported:'导入高程'};
  const camera={yaw:.28,pitch:.6};
  const canvas=$('ride'),ctx=canvas.getContext('2d');
  const clock=t=>{
    const two=n=>String(n).padStart(2,'0');
    return (t>=3600?Math.floor(t/3600)+':':'')+two(Math.floor(t/60)%60)+':'+two(Math.floor(t)%60);
  };
  const serial=n=>String(n).padStart(2,'0');
  const distance=n=>Number(n.toPrecision(4)).toLocaleString('zh-CN',{maximumFractionDigits:1});
  const byPlot=new Map();
  const forPlot=id=>jobs.filter(j=>j.field.id===id);
  let jobs=[],job,course,screen,trace,elapsed=0,playing=false,replay=false;
  let previous,frame,lastSaved=0,lastSent=0,stored=null,writable=true;
  function save(){
    if(!writable)return;
    try{
      if(getStored(key)!==stored)throw Error();
      const json=JSON.stringify({active:job?.id,byPlot:[...byPlot],jobs});
      setStored(key,json);
      stored=json;
      lastSaved=performance.now();
    }catch{
      writable=false;
      notify('任务仅保留在当前页面，请检查浏览器空间或其他标签页的改动。');
    }
  }
  // 旧版仅保存地块名称。只迁移唯一匹配项，未匹配的快照仍保留，不将其归入当前地块。
  try{
    stored=getStored(key);
    if(stored){
      const data=JSON.parse(stored);
      const fields=[{id:'demo',name:demoLayout.name},...book.fields];
      let migrated=false;
      for(const item of data.jobs){
        if(item.field.id===undefined){
          const matches=fields.filter(f=>f.name===item.field.name);
          item.field.id=matches.length===1?matches[0].id:null;
          migrated=true;
        }
        if(item.field.id && item.id===data.active)byPlot.set(item.field.id,item.id);
      }
      for(const [id,active] of data.byPlot||[])byPlot.set(id,active);
      jobs=data.jobs;
      if(migrated)save();
    }
  }catch{
    writable=false;
    notify('本机任务列表无法读取，暂用内存模拟。');
  }
  function makeJob(f,kind,name,auto){
    const {width,height,tiles,blocked=[],boundary}=f;
    const field={id:f.id,name:f.name,width,height,tiles,blocked,stops:f.stops};
    if(kind==='imported')field.elevation=f.elevation;
    // 固定任务使用的轮廓，省去原始导入文件及实测任务关联。
    if(boundary)field.boundary={width,height,rings:boundary.rings};
    if(auto || !field.stops.length)field.stops=autoStops(field,'auto',4);
    if(!field.stops?.length)throw Error('田格无法连通，请先在地块设计中调整禁行区或手动规划路线。');
    return {id:crypto.randomUUID(),name,kind,simSpan:demoSpan,field:structuredClone(field),elapsed:0,created:Date.now(),complete:false};
  }
  // 下发平面图的合法边。车端只在通过田界和禁行检查的边内绕行。
  function dispatchPlan(){
    const {id:fieldId,width,height,stops,tiles,blocked,boundary}=job.field;
    const heights=tiles.map((_,i)=>course.surface.z((i%12+.5)*width/12,(Math.floor(i/12)+.5)*height/8));
    const edges=[],allowed=i=>tiles[i] && !blocked.includes(i);
    tiles.forEach((_,i)=>{
      if(!allowed(i))return;
      for(const j of [i+1,i+12]){
        if(allowed(j) && (j===i+12 || j%12!==0) && canCross(boundary,i,j))edges.push([i,j]);
      }
    });
    return {missionId:job.id,fieldId,width,height,heights,edges,stops,
      speed:Number($('timeScale').value),path:plan(job.field).path};
  }
  // HTTP 确认指令是否被接收。进度、轨迹、实时时钟和采样只能来自设备流。
  let linked=false,port=null,rdkPort=null,online=false,device=null,busy=false,stream,lastPacket=0,lastSeen='';
  let tween;
  const active=m=>['running','paused','blocked'].includes(m?.state);
  const current=(item=job)=>item && device?.missionId===item.id && device.fieldId===item.field.id;
  // 同一任务可分别用本机和 X5 演练。保留旧版 SIM-01 的 remote 快照。
  const linkKey=()=>rdkPort?'rdk':'remote';
  const deviceId=()=>rdkPort?'RDK-X5':'SIM-01';
  const remote=(item=job)=>linked?item?.[linkKey()]:null;
  const stateNames={running:'执行中',paused:'已暂停',blocked:'受阻停车',stopped:'已结束',complete:'已完成'};
  function heartbeat(){
    const text=(online?'已连接':lastSeen?'已断开':'等待心跳')+(lastSeen?' · 最近收包 '+lastSeen:' · 仅模拟');
    if($('rdkStatus').textContent!==text)$('rdkStatus').textContent=text;
  }
  function status(){
    const connection=rehearsal?'演示模式 · 仅网页模拟':online?'已连接 · '+(rdkPort?'RDK X5':'SIM-01'):
      rdkPort?(lastSeen?'已断开 · RDK X5':'等待 RDK X5'):port?'等待模拟车':offline?'离线文件':'未启动通信服务';
    if(rdkPort){
      heartbeat();
      $('rdkMode').setAttribute('aria-pressed',linked);
    }
    $('deviceStatus').textContent=rdkPort?'无线联调期间不可用':online?'已连接 · HTTP + WebSocket':connection;
    $('deviceBrief').textContent=(linked?'联机模拟':'网页模拟')+' · '+connection;
    $('pythonMode').disabled=!port || !!rdkPort;
    $('pythonMode').setAttribute('aria-pressed',linked && !rdkPort);
    $('webMode').setAttribute('aria-pressed',!linked);
    $('deviceGuide').hidden=!!rdkPort;
    $('deviceGuide').textContent=online?'点击「下发任务」开始联机巡田。模拟障碍会占用前方一格，小车将尝试绕行。':port?
      '请用 python3 sim_rover.py --port '+port+' 启动模拟车。重连后需要手动继续。':'请打开启用了 --rover-port 的本机平台，再连接独立模拟车。';
    $('roverLabel').textContent=linked?connection:'网页模拟';
    $('roverMode').classList.toggle('online',online && linked);
    $('roverBar').hidden=!linked;
    if(!job || !linked)return;
    const m=remote(),other=!current() && active(device),ready=online && !other;
    const state=!online?'offline':other?'occupied':current()?device.state:'ready';
    const labels={ready:m?'重新下发':'下发任务',running:'暂停',paused:'继续',blocked:'受阻停车',complete:'重新下发',stopped:'重新下发',offline:'等待连接',occupied:'设备占用'};
    const run=$('runMission');
    if($('roverBar').dataset.state!==state || run.textContent.trim()!==labels[state]){
      $('roverBar').dataset.state=state;
      run.innerHTML=icon(state==='running'?'pause':'play')+labels[state];
    }
    run.disabled=busy || !ready || state==='blocked';
    $('obstacle').disabled=busy || !['running','paused'].includes(state);
    $('stopRover').disabled=busy || !online || !active(device);
    $('stopRover').textContent=other?'释放设备':'结束任务';
    $('timeScale').disabled=busy || !ready || state==='blocked';
    if(current() && active(device) && !busy)$('timeScale').value=device.speed;
    $('flightPhase').parentElement.classList.toggle('running',state==='running');
    const note=$('rerouteNote'),owner=other && jobs.find(j=>j.id===device.missionId);
    const reason=!online?(m?'设备离线 · 已冻结显示，等待重连':rdkPort?'等待 X5 心跳 · 点击设备状态，选择「连接小车」':'等待模拟车连接'):other?
      '模拟车正由'+(owner?'「'+owner.field.name+' / '+owner.name+'」':'另一任务')+'占用。返回原任务继续，或先结束它。':
      m && !current()?'设备空闲 · 正在显示上次任务记录。如需再次巡田，请重新下发。':
      m?.blocked.length?'障碍 '+m.blocked.map(zone).join('、')+' · '+m.reason+(m.revision?' · 重规划 '+m.revision+' 次':''):'';
    if(note.textContent!==reason)note.textContent=reason;
    note.hidden=!reason;
    const live=online && !current()?null:m;
    const sensors=live?.sensors,t=live?.telemetry;
    $('coordinates').textContent=t?'X '+fmt(t.x)+'　Y '+fmt(t.y)+' m':'等待定位';
    $('liveMoisture').textContent=sensors?fmt(sensors.moisture)+'%':'—';
    $('liveTemp').textContent=sensors?fmt(sensors.temperature)+' °C':'—';
    $('liveBattery').textContent=sensors?fmt(sensors.battery)+'%':'—';
  }
  async function send(action,value){
    if(!online || (busy && action!=='pause'))return;
    const body={action,missionId:action==='stop'?device?.missionId:job.id};
    if(action==='dispatch')body.plan=dispatchPlan();
    if(value!==undefined)body.value=value;
    busy=true;status();
    try{
      await api('rover',body);
      // 下发后立刻离开任务中心时，首个位置包可能尚未到达。
      if(['dispatch','resume'].includes(action) && (!linked || document.hidden ||
        $('missions').hidden || job?.id!==body.missionId || document.querySelector('dialog[open]'))){
        await api('rover',{action:'pause',missionId:body.missionId});
      }
    }catch(e){notify(e.message);}
    finally{busy=false;status();}
  }
  function chooseMode(next){
    if(playing)pause();
    linked=next;
    status();
    if(job)select(job);
  }
  const deviceDialog=$('deviceDialog'),rdkAction=$('rdkAction'),rdkForget=$('rdkForget');
  const stages=['connecting','deploying','starting','waiting'];
  let rdkRequest=0,rdkTimer;
  function showRdk(info){
    const {state,managed}=info;
    const step=stages.indexOf(state),pending=step>=0 || state==='disconnecting';
    const manual=info.online && !managed;
    rdkAction.dataset.action=managed?'disconnect':pending || manual?'':'connect';
    rdkAction.disabled=!info.enabled || (pending && !managed) || state==='disconnecting' || manual;
    rdkAction.textContent=!info.enabled?'不可用':pending?(state==='disconnecting'?'断开中':managed?'取消连接':'连接中'):
      manual?'手动连接':managed?'断开连接':state==='error'?'重试连接':'连接小车';
    const message=$('rdkMessage');
    message.classList.toggle('error',state==='error');
    const text=manual?'手动连接已就绪。请在建立连接的终端断开。':
      state==='idle' && info.enabled && !info.rememberAvailable?'先连上小车 Wi-Fi。如有提示，请在 Mac 弹窗内输入板端登录密码。':info.message;
    if(message.textContent!==text)message.textContent=text;
    $('rdkCredential').hidden=!info.rememberAvailable;
    rdkForget.disabled=!info.rememberAvailable || pending;
    const note=$('rdkCredentialNote'),hint=info.credentialNote || '在 Mac 登录弹窗勾选「记住密码」，下次可直接连接。';
    if(note.textContent!==hint)note.textContent=hint;
    const steps=$('rdkSteps').children;
    for(let i=0;i<steps.length;i++){
      const item=steps[i];
      item.classList.toggle('done',info.online || i<step);
      item.setAttribute('aria-current',!info.online && i===step?'step':'false');
    }
    return pending;
  }
  // 弹窗关闭即停止轮询。旧请求不得覆盖重试后的状态，也不自动重发连接指令。
  async function updateRdk(action){
    if(!rdkPort || !deviceDialog.open)return;
    clearTimeout(rdkTimer);
    const request=++rdkRequest;
    if(action && action!=='forget'){
      const connecting=action==='connect';
      if(connecting && !linked)chooseMode(true);
      showRdk({enabled:true,rememberAvailable:!$('rdkCredential').hidden,
        state:connecting?'connecting':'disconnecting',message:connecting?'正在识别设备…':'正在断开连接…'});
    }
    try{
      const info=await api('rdk',action?{action}:undefined);
      if(request!==rdkRequest || !deviceDialog.open)return;
      const pending=showRdk(info);
      if(info.enabled)rdkTimer=setTimeout(()=>updateRdk(),pending?500:2000);
    }catch(e){
      if(request!==rdkRequest || !deviceDialog.open)return;
      if(action==='forget'){
        rdkTimer=setTimeout(()=>updateRdk(),2000);
        throw e;
      }
      showRdk({enabled:true,state:'error',message:e.message});
      rdkAction.dataset.action='';
      rdkAction.textContent='刷新状态';
    }
  }
  rdkForget.onclick=()=>dialog('忘记小车密码？','仅从这台 Mac 的钥匙串中移除当前小车的登录密码。小车密码和当前连接不受影响。',[],()=>{
    if(rdkForget.disabled)throw Error('设备状态已变化，请稍后重试。');
    return updateRdk('forget');
  });
  rdkAction.onclick=()=>{
    if(rdkAction.disabled)return;
    const action=rdkAction.dataset.action;
    if(action==='disconnect' && active(device)){
      return dialog('断开无线连接？','车端模拟任务将暂停，断开后最多保留 10 分钟。重新连接后需手动继续。',[],()=>updateRdk(action));
    }
    updateRdk(action);
  };
  $('roverMode').onclick=$('deviceSettings').onclick=()=>{
    if(rehearsal)return notify('演示模式仅使用网页模拟。');
    pause();status();
    rdkAction.disabled=rdkForget.disabled=true;
    present(deviceDialog);
    updateRdk();
  };
  deviceDialog.onclose=()=>{
    if(deviceDialog.open)return;
    clearTimeout(rdkTimer);
    rdkRequest++;
  };
  $('closeDevice').onclick=()=>deviceDialog.close();
  $('rdkMode').onclick=$('pythonMode').onclick=e=>{
    if(e.currentTarget.id==='rdkMode' && !rdkPort){
      const guide=$('rdkGuide');
      guide.open=true;
      guide.querySelector('summary').focus({preventScroll:true});
      guide.scrollIntoView({block:'nearest'});
      return;
    }
    chooseMode(true);
    deviceDialog.close();
  };
  $('webMode').onclick=()=>{chooseMode(false);deviceDialog.close();};
  $('timeScale').onchange=()=>{
    if(linked && current() && active(device))send('speed',Number($('timeScale').value));
  };
  $('obstacle').onclick=()=>send('obstacle');
  $('stopRover').onclick=()=>{
    if(current())return send('stop');
    const occupied=device?.missionId;
    dialog('释放模拟车？','模拟车正执行其他任务。确认后将结束该任务，并保留已采集的样本。',[],()=>{
      if(!online || !active(device) || device.missionId!==occupied)throw Error('设备状态已变化，请关闭后重新查看。');
      return send('stop');
    });
  };
  function disconnect(){
    online=false;device=null;status();
    if(remote()?.state==='running' && !$('missions').hidden)drawFrame();
  }
  function receive(packet){
    if(packet.type==='status'){
      if(!packet.online)disconnect();
      return;
    }
    if(packet.type!=='telemetry' || packet.schema!=='aqua.link.v1' || packet.simulated!==true || packet.deviceId!==deviceId())return;
    const m=packet.mission;
    if(m){
      const t=m.telemetry,s=m.sensors;
      if(!t || !s || !Number.isInteger(t.count) || !Array.isArray(m.samples) || m.samples.length!==t.count ||
        !Array.isArray(m.path) || !m.path.length || !Array.isArray(m.blocked) ||
        m.samples.some(p=>p?.modules?.simulated!==true || !Number.isFinite(p.moisture)) ||
        ![t.x,t.y,t.z,t.distance,t.elapsed,t.heading,t.probe,s.moisture,s.temperature,s.battery].every(Number.isFinite))return;
    }
    const changed=!online || device?.missionId!==m?.missionId || device?.state!==m?.state;
    online=true;lastPacket=performance.now();device=m;
    if(rdkPort){lastSeen=new Date().toTimeString().slice(0,8);heartbeat();}
    const item=m && jobs.find(j=>j.id===m.missionId && j.field.id===m.fieldId);
    if(!item){if(changed)status();return;}
    const old=item[linkKey()];
    const rebuilt=!old || old.revision!==m.revision || old.blocked.length!==m.blocked.length;
    item[linkKey()]=m;
    if(changed || rebuilt || (m.state==='running' && lastPacket-lastSaved>4000))save();
    if(!linked || item!==job || $('missions').hidden){
      if(changed)status();
      return;
    }
    if(rebuilt)select(job,true);
    else{
      elapsed=m.telemetry.elapsed;
      status();
      if(changed || m.state==='running')drawFrame(changed?null:old.telemetry);
    }
    if(changed && m.state==='complete')notify('模拟车已完成巡田，可在任务记录查看车端采样。');
  }
  function connect(){
    stream=new WebSocket('ws://127.0.0.1:'+port+'/watch');
    stream.onmessage=e=>receive(JSON.parse(e.data));
    stream.onclose=()=>{
      disconnect();
      setTimeout(connect,1800);
    };
  }
  if(!offline && !rehearsal)api('rover').then(info=>{
    if(!info.port)return;
    port=info.port;
    if(info.rdkPort){
      rdkPort=info.rdkPort;
      $('rdkPanel').classList.toggle('ready',true);
      rdkAction.hidden=$('rdkProgress').hidden=false;
      if(deviceDialog.open)updateRdk();
      $('rdkMark').setAttribute('href','#i-check');
      $('tunnelCommand').textContent='ssh -NT -o ExitOnForwardFailure=yes -L 127.0.0.1:'+rdkPort+':127.0.0.1:18765 用户名@无线地址';
      $('rdkCommand').textContent='python3 server.py --rover-port '+port+' --rdk-port '+rdkPort;
    }
    if(!playing)chooseMode(true);
    connect();
    setInterval(()=>{if(online && performance.now()-lastPacket>3600)stream.close();},1000);
  }).catch(()=>status());

  function select(item,keepCamera=false){
    const m=remote(item);
    // 旧任务按原始尺寸回放。新任务限制模拟高差，导入地形始终保留原始值。
    const next=missionCourse(item.field,makeSurface(item.field,item.kind,item.simSpan??Infinity),m?.path);
    if(keepCamera)next.surface.tint=course.surface.tint;
    byPlot.set(item.field.id,item.id);
    $('missionWorkspace').hidden=false;
    $('missionEmpty').hidden=true;
    job=item;
    course=next;
    replay=false;
    elapsed=linked?(m?.telemetry.elapsed||0):job.complete?course.duration:job.elapsed;
    $('missionNo').textContent=serial(forPlot(job.field.id).indexOf(job)+1);
    $('missionLabel').textContent=job.name;
    $('missionPlot').textContent=currentPlot().name;
    $('duration').textContent=clock(course.duration);
    $('terrainHint').textContent=names[job.kind]+' · 2.5D'+(course.surface.exaggeration===1?'':' · 高度显示 ×'+course.surface.exaggeration)+' · 车辆放大示意';
    $('terrainLayer').setAttribute('aria-pressed',course.surface.tint);
    $('terrainLayer').lastElementChild.textContent=course.surface.tint?'作物图':'高程图';
    $('elevationScale').hidden=!course.surface.tint;
    $('elevationScale').firstElementChild.textContent=course.surface.min.toFixed(2)+' m';
    $('elevationScale').lastElementChild.textContent=course.surface.max.toFixed(2)+' m';
    $('playhead').max=course.duration;
    const {min,max}=course.surface;
    const line=course.trace.map(p=>[300*p.distance/(course.meters||1),42-38*(p.z-min)/(max-min||1)].join(',')).join(' ');
    $('profile').innerHTML='<path d="M0,46 L'+line+' L300,46 Z" fill="#53937a26"/>'+
      '<polyline points="'+line+'" fill="none" stroke="#347562" stroke-width="2"/>'+
      '<line id="cursorZ" x1="0" x2="0" y1="0" y2="46" stroke="#d66e3c" stroke-width="2.5"/>';
    if(!keepCamera){camera.yaw=.28;camera.pitch=.6;}
    transport();
    paint();
  }
  function enter(){
    $('missionUnbound').hidden=!!activeField || !survey;
    if(!$('missionUnbound').hidden){
      pause();
      job=null;
      $('missionWorkspace').hidden=$('missionEmpty').hidden=true;
      return;
    }
    const field=currentPlot();
    if(!linked && job?.field.id===field.id){
      $('missionPlot').textContent=field.name;
      paint();return;
    }
    pause();
    const list=forPlot(field.id);
    const current=list.find(j=>j.id===byPlot.get(field.id))||list.at(-1);
    try{
      if(!current)jobs.push(makeJob(field,field.elevation?'imported':'rolling','晨间巡田',false));
      select(current||jobs.at(-1));
    }catch(e){
      job=null;
      $('missionWorkspace').hidden=true;
      $('missionEmpty').hidden=false;
      if(current)notify(e.message);
    }
  }
  function paint(quick=false){
    if(!job)return;
    camera.pitch=Math.max(.45,camera.pitch);
    const {width,height}=job.field;
    const project=renderTerrain($('reliefCanvas'),job.field,camera.yaw,camera.pitch,quick,course.surface);
    screen=p=>project(p.x/width,p.y/height);
    trace=course.trace.map(screen);
    const ground=$('reliefCanvas').getContext('2d');
    for(const cell of [...job.field.blocked,...(remote()?.blocked||[])]){
      const col=cell%12,row=Math.floor(cell/12);
      const pt=(u,v)=>project((col+u)/12,(row+v)/8);
      ground.save();
      ground.beginPath();
      for(const uv of [[0,0],[1,0],[1,1],[0,1]])ground.lineTo(...pt(...uv));
      ground.fillStyle='#8d391bd9';ground.fill();
      ground.beginPath();ground.moveTo(...pt(.25,.25));ground.lineTo(...pt(.75,.75));
      ground.moveTo(...pt(.75,.25));ground.lineTo(...pt(.25,.75));
      ground.strokeStyle='#fff8ec';ground.lineWidth=4;ground.stroke();
      ground.restore();
    }
    drawFrame();
  }
  orbit(canvas,camera,paint);
  $('resetFlight').onclick=()=>{camera.yaw=.28;camera.pitch=.6;paint();};
  $('terrainLayer').onclick=()=>{
    const tint=course.surface.tint=!course.surface.tint;
    $('terrainLayer').setAttribute('aria-pressed',tint);
    $('terrainLayer').lastElementChild.textContent=tint?'作物图':'高程图';
    $('elevationScale').hidden=!tint;
    paint();
  };
  function drawFrame(previousFrame){
    const m=remote(),state=m?.telemetry||missionFrame(course,elapsed);
    cancelAnimationFrame(tween);
    if(previousFrame && !quietMotion.matches && m?.state==='running'){
      // 在相邻的两个车端读数之间沿折线插值，转弯时不穿越田格，不外推位置。
      const start=performance.now(),a=previousFrame;
      const turn=Math.atan2(Math.sin(state.heading-a.heading),Math.cos(state.heading-a.heading));
      const interpolate=now=>{
        if(remote()!==m || $('missions').hidden)return;
        const f=Math.min(1,Math.max(0,(now-start)/95));
        if(f>=1){drawVehicle(state);return;}
        const d=a.distance+(state.distance-a.distance)*f;
        const i=course.trace.findIndex(p=>p.distance>d);
        const p=course.trace[i-1]||a,q=course.trace[i]||state;
        const ratio=(d-p.distance)/(q.distance-p.distance||1);
        drawVehicle({...state,x:p.x+(q.x-p.x)*ratio,y:p.y+(q.y-p.y)*ratio,
          distance:d,heading:a.heading+turn*f,probe:a.probe+(state.probe-a.probe)*f});
        tween=requestAnimationFrame(interpolate);
      };
      tween=requestAnimationFrame(interpolate);
    }else drawVehicle(state);
    const {distance:d,count,phase,z}=state;
    const percent=phase==='done'?100:Math.min(99,Math.floor(elapsed/course.duration*100));
    const next=course.stations[count];
    const action={moving:'前往',turning:'转向',sampling:'采样',done:'已完成'};
    const text=linked?(!m?'等待下发':active(m) && !current()?'上次位置':m.state==='running'?action[phase]:stateNames[m.state]):
      !elapsed && !playing?'等待出发':(!playing&&phase!=='done'?'已暂停':action[phase]);
    const label=text+(next?' · '+zone(next.cell):'');
    if($('flightPhase').textContent!==label)$('flightPhase').textContent=label;
    $('clock').textContent=clock(elapsed);
    $('flightZ').textContent=z.toFixed(2)+' m';
    $('flightPercent').innerHTML=percent+'<small>%</small>';
    $('flightCount').innerHTML=count+'<small>/ '+course.stations.length+'</small>';
    $('flightMeters').innerHTML=distance(d)+'<small>m</small>';
    $('cursorZ').setAttribute('transform','translate('+(300*d/(course.meters||1))+' 0)');
    $('playhead').value=elapsed;
    $('playhead').style.setProperty('--pos',(phase==='done'?100:Math.min(100,elapsed/course.duration*100))+'%');
  }
  function drawVehicle(s){
    ctx.clearRect(0,0,1672,941);
    const [x,y]=screen(s);
    ctx.lineJoin=ctx.lineCap='round';
    ctx.beginPath();
    for(const p of trace)ctx.lineTo(...p);
    ctx.strokeStyle='#1936266e';ctx.lineWidth=8;ctx.stroke();
    ctx.setLineDash([10,10]);
    ctx.strokeStyle='#fffefa';ctx.lineWidth=4;ctx.stroke();
    ctx.setLineDash([]);
    ctx.beginPath();
    for(let i=0;i<trace.length&&course.trace[i].distance<=s.distance;i++)ctx.lineTo(...trace[i]);
    ctx.lineTo(x,y);
    ctx.strokeStyle='#fff9ee';ctx.lineWidth=9;ctx.stroke();
    ctx.strokeStyle='#ec8149';ctx.lineWidth=5;ctx.stroke();
    for(const [i,p] of course.stations.entries()){
      ctx.beginPath();ctx.arc(...screen(p),i===s.count?11:8,0,2*Math.PI);
      ctx.fillStyle=i<s.count?'#df7138':'#18483d';ctx.fill();
      ctx.strokeStyle='white';ctx.lineWidth=3;ctx.stroke();
    }
    const {surface}=course;
    const angle=a=>{
      const delta=Math.min(job.field.width,job.field.height)/1000;
      const u=delta*Math.cos(a),v=delta*Math.sin(a);
      return Math.atan((surface.z(s.x+u,s.y+v)-surface.z(s.x-u,s.y-v))*surface.exaggeration/(2*delta));
    };
    if(s.probe>0){
      ctx.beginPath();ctx.arc(x,y,48+22*s.probe,0,Math.PI*2);
      ctx.fillStyle='#ffcb6e40';ctx.fill();ctx.strokeStyle='#ffdb90';ctx.stroke();
    }
    const size=Math.min(160,Math.max(107,68000/Math.max(1,canvas.clientWidth)));
    drawRover(ctx,x,y,size,s.heading+camera.yaw,camera.pitch,angle(s.heading+Math.PI/2),
      angle(s.heading),s.distance,s.probe);
  }
  function transport(){
    $('playhead').disabled=linked || !job.complete;
    $('playhead').title=linked?'车端实时进度':job.complete?'拖动查看任意时刻':'完成巡田后可拖动回放';
    $('missionOrigin').textContent=(linked?'联机模拟':replay?'模拟回放':'网页模拟')+' · '+distance(course.meters)+' m';
    if(linked)return status();
    $('timeScale').disabled=$('runMission').disabled=false;
    const label=playing?'暂停':elapsed>=course.duration?'回放任务':elapsed?'继续':'开始巡田';
    $('runMission').innerHTML=icon(playing?'pause':'play')+label;
    $('flightPhase').parentElement.classList.toggle('running',playing);
  }
  function pause(){
    if(linked && current() && device.state==='running')return send('pause');
    if(!playing)return;
    cancelAnimationFrame(frame);playing=false;
    transport();drawFrame();
    if(!replay){save();publishTelemetry();}
  }
  function advance(now){
    if(!playing)return;
    elapsed=Math.min(course.duration,elapsed+Math.max(0,now-previous)*Number($('timeScale').value)/1000);
    previous=now;
    if(!replay){
      job.elapsed=elapsed;
      job.complete=elapsed>=course.duration;
      if(now-lastSaved>4000)save();
      if(!job.complete && now-lastSent>=200)publishTelemetry();
    }
    if(elapsed>=course.duration){
      pause();
      if(!replay)notify('模拟巡田已完成，可在任务记录查看采样与分析。');
      return;
    }
    drawFrame();
    frame=requestAnimationFrame(advance);
  }
  $('runMission').onclick=()=>{
    if(linked)return send(current() && active(device)?device.state==='running'?'pause':'resume':'dispatch');
    if(playing)return pause();
    if(job.complete){
      replay=true;
      if(elapsed>=course.duration)elapsed=0;
    }else if(!job.start){
      job.start=Date.now();
      save();
    }
    previous=performance.now();playing=true;
    if(!replay)publishTelemetry();
    transport();frame=requestAnimationFrame(advance);
  };
  $('playhead').oninput=e=>{
    if(!job.complete)return;
    const target=e.target.valueAsNumber;
    pause();replay=true;elapsed=target;
    transport();drawFrame();
  };
  document.addEventListener('visibilitychange',()=>{if(document.hidden)pause();});
  window.addEventListener('pagehide',pause);

  $('missionPicker').onclick=()=>{
    pause();
    $('missionList').replaceChildren();
    const field=currentPlot();
    forPlot(field.id).forEach((item,i)=>{
      const entry=document.createElement('button');
      entry.setAttribute('aria-pressed',item===job);
      entry.innerHTML='<span>'+serial(i+1)+'</span><b></b>'+icon(item===job?'check':'arrow');
      entry.querySelector('b').textContent=item.name;
      const detail=document.createElement('small');
      const webState=item.complete?'已完成':item.elapsed?'已暂停 · '+clock(item.elapsed):'待开始';
      const m=remote(item);
      const linkState=m?((!current(item) && active(m))?'上次记录':stateNames[m.state])+' · '+clock(m.telemetry.elapsed):'待下发';
      detail.textContent=[field.name,names[item.kind],linked?linkState:webState].join('　/　');
      entry.querySelector('b').append(detail);
      entry.onclick=()=>{select(item);save();$('fleet').close();};
      $('missionList').prepend(entry);
    });
    present($('fleet'));
  };
  $('closeFleet').onclick=()=>$('fleet').close();
  $('closeMission').onclick=()=>$('missionEditor').close();
  $('newMission').onclick=$('addMission').onclick=()=>{
    pause();
    $('fleet').close();
    const f=currentPlot();
    $('missionName').value='巡田任务 '+serial(forPlot(f.id).length+1);
    $('missionField').textContent=f.name;
    refreshTerrain(true);
    present($('missionEditor'));
  };
  function refreshTerrain(reset=false){
    const imported=!!currentPlot().elevation;
    $('relief').querySelector('[value="imported"]').disabled=!imported;
    $('relief').value=imported?'imported':'rolling';
    updatePreview(reset);
  }
  function updatePreview(reset=false){
    const f=currentPlot();
    const select=$('missionRoute');
    if(reset){
      select.options[0].disabled=!f.stops.length;
      select.value=f.stops.length?'saved':'auto';
    }
    const surface=makeSurface(f,$('relief').value);
    surface.tint=true;
    renderTerrain($('reliefPreview'),f,.28,.61,false,surface);
    const stops=select.value==='saved'?f.stops:autoStops(f,'auto',4);
    $('previewHeights').textContent='高差 '+(surface.max-surface.min).toFixed(2)+' m\n'+(stops?stops.length+' 个采样点':'无可用路线');
    $('missionError').hidden=!!stops;
    $('missionError').textContent=stops?'':'区域不连通。请换用已有路线或前往地块设计手动规划。';
    $('createMission').disabled=!stops;
  }
  $('relief').onchange=$('missionRoute').onchange=()=>updatePreview();
  $('missionForm').onsubmit=e=>{
    e.preventDefault();
    try{
      const name=$('missionName').value.trim();
      if(!name)throw Error('请填写任务名称。');
      const item=makeJob(currentPlot(),$('relief').value,name,$('missionRoute').value==='auto');
      jobs.push(item);select(item);save();
      $('missionEditor').close();
    }catch(e){
      $('missionError').hidden=false;
      $('missionError').textContent=e.message;
    }
  };

  // 模拟器仅通过本页事件输出遥测，不收控制指令。回放绝不重新上报。
  function telemetryPacket(){
    const state=job.complete?'complete':playing?'running':job.start?'paused':'ready';
    return {missionId:job.id,deviceId:'SIM-01',simulated:true,state,telemetry:missionFrame(course,job.elapsed)};
  }
  function publishTelemetry(){
    lastSent=performance.now();
    const detail={schema:'aqua.telemetry.v1',...telemetryPacket()};
    window.dispatchEvent(new CustomEvent('aqua:telemetry',{detail}));
  }
  function webSamples(item,track,count){
    return simulatedPoints(item.field).slice(0,count).map((p,i)=>({
      ...p,time:new Date(item.start+track.stations[i].time*1000).toISOString()
    }));
  }
  // 仅列出当前布局下已有读数的任务，读取快照不会启动任务或向设备发送指令。
  function recordedRuns(plot){
    const runs=[];
    for(const item of forPlot(plot.id)){
      const f=item.field;
      if(plot.width!==f.width || plot.height!==f.height || plot.tiles.some((v,i)=>v!==f.tiles[i]))continue;
      if(item.rdk?.samples?.length)runs.push({label:item.name+' · RDK X5',points:item.rdk.samples});
      if(item.remote?.samples?.length)runs.push({label:item.name+' · SIM-01',points:item.remote.samples});
      if(item.start && item.elapsed>0){
        const track=missionCourse(f,makeSurface(f,item.kind,item.simSpan??Infinity));
        const count=missionFrame(track,item.elapsed).count;
        if(count)runs.push({label:item.name+' · 网页',points:webSamples(item,track,count)});
      }
    }
    return runs;
  }
  // 只读联调协议。米制路径含绕行节点，探针只在 stations 指定位置停靠。
  function snapshot(){
    const field=job.field,m=remote();
    const packet=linked?{deviceId:deviceId(),simulated:true,missionId:job.id,state:m?.state||'ready',
      telemetry:m?.telemetry||missionFrame(course,0),sensors:m?.sensors,revision:m?.revision||0}:telemetryPacket();
    const samples=linked?(m?.samples||[]):webSamples(job,course,packet.telemetry.count);
    return {schema:'aqua.mission.v1',...packet,name:job.name,
      frame:{unit:'m',origin:'top-left',x:'right',y:'down',heading:'clockwise radians from +x',z:'up'},
      field:{id:field.id,width:field.width,height:field.height,tiles:field.tiles,blocked:field.blocked,
        rings:field.boundary?.rings,terrain:job.kind,dynamicBlocked:m?.blocked},
      path:course.path,stations:course.stations,samples};
  }
  $('missionLog').onclick=async()=>{
    const selected=job;
    await pause();
    if(job!==selected || $('missions').hidden)return;
    const {samples,path,field}=snapshot();
    const item=job,logTime=job.elapsed;
    $('logContext').textContent=job.name+(linked?' · '+deviceId():' · 网页')+' · 模拟采样 '+samples.length+' / '+course.stations.length+' · '+new Date(job.created).toLocaleDateString('zh-CN');
    $('flightSamples').replaceChildren();
    samples.forEach((p,i)=>{
      const station=course.stations[i];
      const row=$('flightSamples').insertRow();
      for(const v of [clock(p.modules.elapsed??station.time),zone(station.cell),(p.modules.z??station.z).toFixed(2)+' m',p.moisture+'%'])row.insertCell().textContent=v;
    });
    const msg=$('missionResult');
    const use=$('useMissionSamples');
    let requested=false;
    use.disabled=!samples.length || offline;
    use.onclick=async()=>{
      requested=true;
      use.disabled=true;
      try{
        await useMissionSamples(item,samples,path,field.dynamicBlocked);
        $('flightLog').close();
      }catch(e){msg.textContent=e.message;}
      finally{use.disabled=false;}
    };
    msg.textContent=!samples.length?'尚未完成采样。停车并收回探针后记录读数。':offline?
      '可导出模拟记录。在本机服务中打开可计算缺水风险。':'正在调用本机估算…';
    present($('flightLog'));
    if(!samples.length || offline)return;
    const cfg={...config,width:item.field.width,height:item.field.height};
    let text;
    try{
      const data=await engine.analyze({points:samples,config:cfg});
      trimResult(data,item.field);
      text='当前目标 '+cfg.target+'% · 可估算面积占比 '+fmt(data.coverage*100)+'% · '+validation(data,true)+
        (data.coverage?' · 高风险 '+data.cells.filter(c=>c.risk==='high').length+' 格 · 建议补水 '+waterVolume(data.liters)+' m³':' · 需要补测');
    }catch{text='本机估算暂不可用，模拟记录仍可导出。';}
    if(!requested && job===item && job.elapsed===logTime)msg.textContent=text;
  };
  $('closeLog').onclick=()=>$('flightLog').close();
  $('exportMission').onclick=()=>{
    const link=document.createElement('a');
    link.href=URL.createObjectURL(new Blob([JSON.stringify(snapshot(),null,2)],{type:'application/json'}));
    link.download='Aqua-SIM-'+(linked && rdkPort?'RDK-X5-':'')+job.id+'.json';
    link.click();setTimeout(()=>URL.revokeObjectURL(link.href),1000);
  };
  function recheck(missing){
    $('recheck').hidden=!points.length || !missing;
    if($('recheck').hidden)return;
    $('recheckCount').textContent=missing;
    const button=$('planRecheck'),note=$('recheckNote');
    button.disabled=true;
    if(!activeField && survey){
      note.textContent='请先在巡田总览的「地块设计」中保存这批采样对应的田地。';
      return;
    }
    const plot=currentPlot(),obstacles=missionReview?.obstacles||[];
    const blocked=[...(plot.blocked||[]),...obstacles];
    const field={...plot,blocked};
    const targets=new Set();
    result.cells.forEach((c,i)=>{
      if(c.risk==='unknown' && !blocked.includes(i))targets.add(i);
    });
    const stops=autoStops(field,'auto',1,targets);
    if(!stops){
      note.textContent=targets.size?'待补测格之间没有可通行的路线，请检查田界与禁行区。':'待补测格均在禁行区或障碍处，请人工复核。';
      return;
    }
    note.textContent='规划 '+stops.length+' 个采样点'+(missing>stops.length?'，跳过 '+(missing-stops.length)+' 个禁行或障碍格':'')+
      '。请在任务中心确认后手动启动模拟。补测结果单独查看。';
    button.disabled=false;
    button.onclick=()=>{
      const latest={...currentPlot(),blocked,stops};
      const item=makeJob(latest,latest.elevation?'imported':'rolling','分区补测 · '+stops.length+' 格',false);
      item.recheck={sourceSimulated:readOnly(),obstacles};
      const pending=forPlot(field.id).find(j=>j.recheck && !j.start && !j.remote && !j.rdk &&
        JSON.stringify(j.recheck)===JSON.stringify(item.recheck) && JSON.stringify(j.field)===JSON.stringify(item.field));
      if(!pending)jobs.push(item);
      select(pending||item);
      save();
      showPage('missions');
    };
  }
  return {enter,pause,refreshTerrain,recheck,recordedRuns};
}
// 一级选择确定地块。任务样本只作为当前页面的临时数据源，不改变采样批次。
async function useMissionSamples(item,samples,route,obstacles){
  const field=currentPlot(),snapshot=item.field;
  // 补测路线沿用上一次的障碍，但这些障碍不属于田地永久禁行区。
  const inherited=item.recheck?.obstacles||[];
  const blocked=snapshot.blocked.filter(i=>!inherited.includes(i));
  if(field.id!==snapshot.id || field.width!==snapshot.width || field.height!==snapshot.height ||
    field.tiles.some((t,i)=>t!==snapshot.tiles[i]) || samples.some(p=>!inside(field,p)) ||
    (field.blocked?.length||0)!==blocked.length || blocked.some(i=>!field.blocked.includes(i)))
    throw Error('地块已变更。原任务仍可回放和导出，请为当前田地新建任务。');
  // 使用车端实际经过的格子，避免查看报告时把绕行画回原计划。
  let count=0;
  const path=[];
  for(const point of route){
    path.push(point.cell);
    if(point.cell===snapshot.stops[count] && ++count===samples.length)break;
  }
  const log=$('flightLog');
  log.inert=true;
  try{
    const priorTrial=trial()?points:missionReview?.priorTrial;
    await load(survey,config,activeField,false,{name:item.name,samples,path,priorTrial,obstacles:[...inherited,...(obstacles||[])]});
    showPage('analysis');
  }finally{log.inert=false;}
}
$('flightLog').oncancel=e=>{if($('flightLog').inert)e.preventDefault();};
$('exitReview').onclick=async()=>{
  const controls=['switchField','refresh','openSettings','exitReview','editField','source','openElevation','missionsTab'];
  controls.forEach(id=>$(id).disabled=true);
  try{await load(survey,config,activeField,!!missionReview?.priorTrial,null);}
  catch(e){notify('返回原批次失败。'+e.message);}
  finally{controls.forEach(id=>$(id).disabled=false);}
};
const preferences=$('preferences');
$('demoBar').hidden=!rehearsal;
$('toggleDemo').hidden=rehearsal;
$('toggleDemo').onclick=()=>{location.search='?demo=1';};
$('restartDemo').onclick=()=>location.reload();
$('exitDemo').onclick=()=>{location.search='';};
if(rehearsal){
  for(const id of ['modelSettings','source','deviceSettings','hubLaunch','openHub','changeSurvey','add'])$(id).hidden=true;
  $('source').onclick=()=>notify('演示模式使用临时样本。退出后可切换本机批次。');
  $('recordNote').title='演示模式不会读写实测批次';
}
$('openSettings').onclick=()=>{
  missionsView.pause();
  const current=currentPlot();
  $('prefField').textContent=$('fieldScope').textContent+' · '+current.name;
  $('modelBrief').textContent=offline?'离线预览 · 需启动本机服务':model.revision?model.model:'Model Hub · 选择本机或云端模型';
  $('algoBrief').textContent='空间 kNN · '+(offline?'离线快照':'已启用')+' · 目标含水率 '+config.target+'%';
  $('sourceBrief').textContent=missionReview?'查看模拟任务 · '+missionReview.name:survey?'采样批次 · '+survey:activeField?'关联本机数据库的采样批次':'演示数据 · 打开独立批次';
  $('heightBrief').textContent=!activeField && survey?'请先在地块设计中保存田地':current.elevation?'已导入 · 管理地形与高程':'导入扫描点云或高程网格，可试用模拟点云';
  present(preferences);
};
$('closePreferences').onclick=()=>preferences.close();
preferences.addEventListener('click',e=>{
  if(e.target.closest('.setting-row'))preferences.close();
},true);
$('modelSettings').onclick=()=>$('hubLaunch').click();
$('bindField').onclick=$('designSettings').onclick=()=>$('editField').click();
$('dataSource').onclick=()=>missionReview?$('exitReview').click():$('source').click();
$('fixRoute').onclick=()=>openStudio(false,'plan');

const elevationDialog=$('elevationDialog');
const heightView={yaw:.29,pitch:.62};
let pendingGrid,chosenPlot,importVersion=0,cloudWorker,cloudPreview,shownGrid,heightMode;
function drawHeight(quick=false){
  const canvas=$('heightCanvas'),grid=shownGrid;
  const profile=grid?importedSurface(chosenPlot,grid):makeSurface(chosenPlot,'flat');
  profile.tint=heightMode==='viewHeight';
  if(heightMode==='viewCloud')profile.cloud=cloudPreview;
  const project=renderTerrain(canvas,chosenPlot,heightView.yaw,heightView.pitch,quick,profile);
  if(profile.tint && grid?.scan?.filled.length){
    const ctx=canvas.getContext('2d');
    ctx.save();
    ctx.scale(canvas.width/1672,canvas.height/941);
    ctx.fillStyle='#ce6227';ctx.strokeStyle='#fff9ed';ctx.lineWidth=2;
    for(const i of grid.scan.filled){
      const x=grid.xs[i%grid.xs.length],y=grid.ys[Math.floor(i/grid.xs.length)];
      ctx.beginPath();ctx.arc(...project(x/chosenPlot.width,y/chosenPlot.height),7,0,2*Math.PI);
      ctx.fill();ctx.stroke();
    }
    ctx.restore();
  }
}
orbit($('heightCanvas'),heightView,drawHeight);
const heightModes=['viewCloud','viewHeight','viewTerrain'];
function showHeightMode(mode){
  heightMode=mode;
  heightModes.forEach(id=>$(id).setAttribute('aria-pressed',mode===id));
  $('heightViews').style.setProperty('--active',heightModes.indexOf(mode));
  drawHeight();
  const grid=shownGrid,scan=grid?.scan;
  let info='平面地块 · 拖动旋转';
  if(grid){
    const surface=importedSurface(chosenPlot,grid);
    info=grid.xs.length+' × '+grid.ys.length+' 点';
    if(!scan)info+=' · 高差 '+(surface.max-surface.min).toFixed(2)+' m';
    if(mode==='viewCloud')info='抽样显示 '+(cloudPreview.length/3).toLocaleString('en-US')+' 点 · 按高度着色';
    else if(mode==='viewHeight' && scan?.filled.length)info+=' · 橙点为插值';
    else info+=' · 拖动旋转';
  }
  $('heightInfo').textContent=info;
  if(!quietMotion.matches && elevationDialog.open)$('heightCanvas').animate(
    [{opacity:.25,scale:'.96'},{opacity:1,scale:'1'}],{duration:380,easing:'cubic-bezier(.18,.82,.23,1)'});
}
heightModes.forEach(id=>$(id).onclick=()=>showHeightMode(id));

function terrainPreview(grid,preview=null){
  shownGrid=grid;
  cloudPreview=preview;
  $('viewCloud').disabled=!preview;
  $('viewHeight').disabled=!grid;
  $('exportHeight').hidden=!grid;
  const scan=grid?.scan;
  $('heightBadge').classList.toggle('sim',!!scan?.simulated);
  const kind=scan?(scan.simulated?'模拟点云':'扫描点云'):'高程网格';
  $('heightBadge').textContent=grid?kind+(pendingGrid?' · 待应用':rehearsal?' · 演示':' · 已保存'):'当前田地';
  $('cloudStats').hidden=!scan;
  if(scan){
    const surface=importedSurface(chosenPlot,grid);
    $('cloudCount').textContent=scan.used.toLocaleString('en-US');
    $('cloudCount').title='文件总计 '+scan.total+' 点，忽略田外 '+(scan.total-scan.used)+' 点';
    $('cloudCoverage').innerHTML=fmt(100*(1-scan.filled.length/scan.nodes))+'<small>%</small>';
    $('cloudFilled').textContent=scan.filled.length;
    $('cloudRange').innerHTML=(surface.max-surface.min).toFixed(2)+'<small>m</small>';
  }
  showHeightMode(grid?'viewHeight':'viewTerrain');
}
function stopImport(){
  importVersion++;
  cloudWorker?.terminate();
  cloudWorker=null;
  $('heightViews').inert=false;
  $('heightMap').setAttribute('aria-busy','false');
}
function openTerrain(){
  missionsView.pause();
  stopImport();
  chosenPlot=currentPlot();
  pendingGrid=null;
  Object.assign(heightView,{yaw:.29,pitch:.62});
  $('elevationField').textContent=chosenPlot.name+'　/　'+fmt(chosenPlot.width)+' × '+fmt(chosenPlot.height)+' m';
  $('heightGuide').textContent='先对齐本田坐标，单位米。左上角 (0,0)，右下角 ('+
    chosenPlot.width+','+chosenPlot.height+')，向右为 x，向下为 y，向上为 z。田外点会被忽略。';
  $('heightGuide').parentElement.open=false;
  $('heightScope').textContent=rehearsal?'仅本机处理，演示模式刷新后重置。':
    '仅在浏览器保存网格，不保留原始点云。应用后更新总览和新任务，已有任务不变。';
  $('saveElevation').disabled=true;
  $('saveElevation').textContent='应用到当前田地';
  $('clearElevation').hidden=!chosenPlot.elevation;
  $('elevationError').hidden=true;
  const temporary=!!survey && !activeField;
  $('sampleCloud').disabled=$('browseCloud').disabled=$('browseHeight').disabled=temporary;
  if(temporary){
    $('elevationError').hidden=false;
    $('elevationError').textContent='独立批次尚未绑定田地。请先在总览进入地块设计，保存成田地后再导入。';
  }
  terrainPreview(chosenPlot.elevation);
  present(elevationDialog);
  elevationDialog.scrollTop=0;
}
$('openElevation').onclick=$('heightSettings').onclick=$('missionElevation').onclick=openTerrain;
$('closeElevation').onclick=()=>elevationDialog.close();
elevationDialog.onclose=()=>{
  if(elevationDialog.open)return;
  stopImport();
  cloudPreview=shownGrid=pendingGrid=null;
};

// Worker 只运行平台自带的解析和计算函数，文件内容始终作为数据传入。离线版共用此路径。
function convertScan({data:{buffer,extension,field}}){
  try{
    if(!buffer)buffer=new TextEncoder().encode(exampleCloud(field)).buffer;
    postMessage(cloudGrid(buffer,extension,field));
  }catch(error){postMessage({error:error.message});}
}
async function importTerrain(file,cloud){
  if($('browseHeight').disabled || !elevationDialog.open)return;
  stopImport();
  const version=importVersion;
  pendingGrid=null;
  $('saveElevation').disabled=true;
  $('saveElevation').textContent='应用到当前田地';
  $('elevationError').hidden=true;
  $('exportHeight').hidden=true;
  $('heightViews').inert=true;
  $('heightMap').setAttribute('aria-busy','true');
  $('heightInfo').textContent=cloud?'正在估算地面并检查覆盖…':'正在校验高程网格…';
  function finish({grid,preview,error}){
    if(version!==importVersion || !elevationDialog.open)return;
    stopImport();
    try{
      if(error)throw Error(error);
      importedSurface(chosenPlot,grid);
      pendingGrid=grid;
      terrainPreview(grid,preview);
      $('saveElevation').disabled=false;
    }catch(err){
      pendingGrid=null;
      terrainPreview(chosenPlot.elevation);
      $('elevationError').hidden=false;
      $('elevationError').textContent=err.message;
    }
  }
  try{
    if(!cloud){
      if(file.size>512*1024)throw Error('网格超过 512 KiB。若为散点，请选择「导入扫描点云」。');
      const text=await file.text();
      if(version===importVersion)finish({grid:parseElevation(text,chosenPlot)});
      return;
    }
    if(file && file.size>24*1024*1024)throw Error('点云超过 24 MiB，请先裁剪或降采样。');
    const buffer=file?await file.arrayBuffer():null;
    if(version!==importVersion)return;
    const extension=file?file.name.split('.').pop().toLowerCase():'xyz';
    const source=[segmentsTouch,ringSide,inside,readCloud,exampleGround,exampleCloud,cloudGrid,convertScan].join('\n')+'\nonmessage=convertScan;';
    const url=URL.createObjectURL(new Blob([source],{type:'text/javascript'}));
    try{cloudWorker=new Worker(url);}finally{URL.revokeObjectURL(url);}
    cloudWorker.onmessage=e=>finish(e.data);
    cloudWorker.onerror=()=>finish({error:'本机点云处理失败，请检查文件或重新打开平台。'});
    const {width,height,tiles,boundary}=chosenPlot;
    cloudWorker.postMessage({buffer,extension,field:{width,height,tiles,boundary}},buffer?[buffer]:[]);
  }catch(err){finish({error:err.message});}
}
$('browseHeight').onclick=()=>$('heightFile').click();
$('browseCloud').onclick=()=>$('cloudFile').click();
$('sampleCloud').onclick=()=>importTerrain(null,true);
for(const id of ['cloudFile','heightFile'])$(id).onchange=e=>{
  const file=e.target.files[0];
  e.target.value='';
  if(file)importTerrain(file,id==='cloudFile');
};
const cloudDrop=$('cloudDrop');
cloudDrop.ondragover=e=>{
  e.preventDefault();
  if(!$('browseCloud').disabled)cloudDrop.classList.add('over');
};
cloudDrop.ondragleave=()=>cloudDrop.classList.remove('over');
cloudDrop.ondrop=e=>{
  e.preventDefault();
  cloudDrop.classList.remove('over');
  const files=e.dataTransfer.files;
  if(files.length===1)importTerrain(files[0],true);
  else if(files.length){
    $('elevationError').hidden=false;
    $('elevationError').textContent='每次请选择一份点云文件。';
  }
};
function downloadTerrain(text,name){
  const link=document.createElement('a');
  link.href=URL.createObjectURL(new Blob([text],{type:name.endsWith('.csv')?'text/csv':'text/plain'}));
  link.download=name;
  link.click();
  setTimeout(()=>URL.revokeObjectURL(link.href),1000);
}
$('downloadElevation').onclick=()=>downloadTerrain(elevationExample(chosenPlot),'Aqua-高程示例.csv');
$('downloadCloud').onclick=()=>downloadTerrain(exampleCloud(chosenPlot),'Aqua-模拟点云.xyz');
$('exportHeight').onclick=()=>downloadTerrain(gridCSV(shownGrid),shownGrid.scan?.simulated?'Aqua-模拟点云高程.csv':'Aqua-田地高程.csv');
$('clearElevation').onclick=()=>{
  stopImport();
  pendingGrid=null;
  terrainPreview(null);
  $('heightInfo').textContent='移除后将恢复平面';
  $('elevationError').hidden=true;
  $('saveElevation').textContent='确认移除高程';
  $('saveElevation').disabled=false;
};
$('saveElevation').onclick=()=>{
  try{
    if(chosenPlot.id!==currentPlot().id)throw Error('田地已切换，请重新导入。');
    if(activeField){
      const next={...activeField,elevation:pendingGrid};
      remember(next);
      activeField=next;
    }else remember(null,pendingGrid);
    threeD=true;cover=true;
    renderModel();closeDetail();
    if($('missionEditor').open)missionsView.refreshTerrain();
    elevationDialog.close();
    if(!$('missionEditor').open)notify(pendingGrid?'已保存本田高程，新任务将默认使用。':'已移除本田高程。');
  }catch(e){
    $('elevationError').hidden=false;
    $('elevationError').textContent=e.message;
  }
};


const missionsView=setupMissions();


activeField=book.fields.find(f=>f.id===book.active) || null;
survey=activeField?.survey||'';
config=layoutConfig(activeField);
refresh(true);
if(!offline && !rehearsal)readModel(false);
