'use strict';

// 补传可能改变入库顺序。时间轴使用采样时间，原始批次与同一时刻的顺序保持不变。
function surveyTimeline(points){
  const samples=[...points].sort((a,b)=>Date.parse(a.time)-Date.parse(b.time));
  const times=samples.map(p=>Date.parse(p.time)-Date.parse(samples[0].time));
  if(!times.length || !times.every(Number.isFinite))throw Error('缺少可回放的带时区采样时间。');
  return {samples,times};
}
function atSurveyTime(times,ms){
  const next=times.findIndex(t=>t>ms);
  return next<0?times.length-1:Math.max(0,next-1);
}

function checkPair(a,b){
  if(a.simulated!==b.simulated)throw Error('模拟数据与实测批次不能对比，请选择同一来源。');
  let missing=false;
  for(const [key,name] of [['field_id','田地编号'],['depth_mm','探针插深'],['calibration_id','标定版本']]){
    if(a[key]==null || b[key]==null)missing=true;
    else if(a[key]!==b[key])throw Error('两次巡田的'+name+'不一致，无法对比。');
  }
  return !a.simulated && Boolean(missing || a.incomplete || b.incomplete);
}

// 固定同一网格、田界与决策参数，只累计两轮都有结果的等面积格。
function surveyDelta(a,b,tiles){
  const before={high:0,liters:0},after={high:0,liters:0};
  let count=0,sum=0;
  const values=tiles.map((tile,i)=>{
    if(!tile || a[i].moisture==null || b[i].moisture==null)return null;
    const change=b[i].moisture-a[i].moisture;
    count++;
    sum+=change;
    before.high+=Number(a[i].risk==='high');
    after.high+=Number(b[i].risk==='high');
    before.liters+=a[i].liters;
    after.liters+=b[i].liters;
    return change;
  });
  return {values,count,before,after,average:count?sum/count:null};
}

if(typeof document!=='undefined')setupSurveyDesk();

function setupSurveyDesk(){
  const desk=$('surveyDesk'),first=$('surveyA'),second=$('surveyB');
  const imports=[],follow=JSON.parse($('demoData').textContent).follow;
  const canImport=!offline && !rehearsal;
  const sources=[];
  let plot,comparison,revision=0,frame,elapsed,previous,index,timeline;
  const pad=n=>String(n).padStart(2,'0');
  const clock=ms=>{
    const s=Math.floor(ms/1000);
    return (s>=3600?Math.floor(s/3600)+':':'')+pad(Math.floor(s/60)%60)+':'+pad(s%60);
  };
  function message(id,text=''){
    $(id).textContent=text;
    $(id).hidden=!text;
  }
  function facts(id,rows){
    const list=$(id);
    list.replaceChildren();
    for(const [key,value] of rows){
      const line=document.createElement('div');
      line.append(document.createElement('dt'),document.createElement('dd'));
      line.firstChild.textContent=key;
      line.lastChild.textContent=value;
      list.append(line);
    }
  }
  function metadata(samples){
    const data={incomplete:false};
    for(const key of ['field_id','depth_mm','calibration_id']){
      const values=samples.map(p=>p.modules?.[key]);
      data[key]=values.find(v=>v!=null);
      if(values.some(v=>v==null))data.incomplete=true;
      if(values.some(v=>v!=null && v!==data[key]))throw Error('批次内 '+key+' 不一致。');
    }
    return data;
  }
  function belongs(name,id){
    if(name && book.fields.some(f=>f.survey===name && f.id!==plot.id))return false;
    if(!activeField && survey)return true;
    return id==null || id===plot.id || id===plot.name;
  }
  function inspect(entry,samples){
    if(!samples.length)throw Error('该批次暂无记录。');
    if(!entry.example && samples.some(p=>simulated(p)!==entry.simulated))
      throw Error('数据来源有变，请重新打开回放。');
    const meta=metadata(samples);
    if(!belongs(entry.survey,meta.field_id))throw Error('该批次属于其他田地，请先切换田地。');
    if(samples.some(p=>!inside(plot,p)))throw Error('存在田界外的点，请核对田地、原点和米制坐标。');
    return {...entry,...meta,points:samples};
  }
  async function read(entry){
    const rows=entry.points || (await api('points?survey='+encodeURIComponent(entry.survey))).points;
    return inspect(entry,rows);
  }
  function add(entry){
    const prior=entry.file?sources.findIndex(s=>s.file && s.survey===entry.survey):-1;
    const id=prior<0?sources.push(entry)-1:prior;
    sources[id]=entry;
    const stamp=entry.start || entry.points?.[0]?.time;
    const date=stamp?dateTime({time:stamp}):'';
    const label=[entry.label,date,(entry.points?.length||entry.count)+' 条',entry.simulated?'模拟':'实测'].join(' · ');
    for(const select of [first,second]){
      if(prior<0)select.add(new Option(label,id));
      else select.options[id].textContent=label;
    }
    return String(id);
  }
  function alternative(){
    const a=sources[first.value];
    return String(sources.findIndex((s,i)=>i!==first.selectedIndex && s.simulated===a?.simulated &&
      (!a.survey || a.survey!==s.survey)));
  }
  function setMode(compare){
    comparison=compare;
    $('deskWord').textContent=compare?'Compare':'Replay';
    $('deskTabs').style.setProperty('--active',Number(compare));
    $('compareTab').setAttribute('aria-pressed',compare);
    $('replayTab').setAttribute('aria-pressed',!compare);
    for(const id of ['swapPair','secondSource','deltaPanel','deltaFacts','compareNote'])$(id).hidden=!compare;
    for(const id of ['replayPanel','pointFacts','replayControls'])$(id).hidden=compare;
    if(compare && (!second.value || first.value===second.value))second.value=alternative();
    update();
  }
  async function open(compare){
    plot=currentPlot();
    const request=++revision;
    first.replaceChildren();second.replaceChildren();sources.length=0;
    $('deskField').textContent=plot.name+'　/　'+fmt(plot.width)+' × '+fmt(plot.height)+' m　/　田地编号 '+plot.id;
    $('deskBody').hidden=$('pairConfirm').hidden=$('storeSurvey').hidden=true;
    $('deskWord').textContent=compare?'Compare':'Replay';
    $('importSurvey').hidden=!canImport;
    $('deskTip').textContent=offline?'离线版可回放样本和对比试验田示例。导入与重新估算请启动本机服务。':
      rehearsal?'演示中仅使用模拟样本。退出演示后可导入 CSV 或 JSON。':
      'CSV / JSON · 一份文件一轮巡田。导入仅预览，保存后可在本机再次打开。';
    message('deskStatus','正在读取本田批次…');message('deskError');
    present(desk);
    let saved=[],listError='';
    $('deskTabs').inert=$('importSurvey').disabled=true;
    if(canImport){
      try{saved=(await api('surveys')).surveys;}
      catch(e){listError='本机批次列表暂不可用。'+e.message;}
    }
    if(request!==revision || !desk.open)return;
    $('deskTabs').inert=$('importSurvey').disabled=false;
    if(listError)$('deskTip').textContent=listError;
    if(points.length && (activeField || survey || missionReview)){
      add({label:missionReview?.name||survey||'当前采样',simulated:readOnly(),points,survey:missionReview?null:survey});
    }
    for(const item of imports)if(item.plot===plot.id && !item.saved)add(item);
    if(plot.id==='demo'){
      const pair=[
        {label:'初次巡田',points:demo,example:'previewData'},
        {label:'复测巡田',points:follow,example:'followPreview'}
      ];
      for(const example of pair)add({...example,simulated:true});
    }
    for(const s of saved){
      if(s.mixed || !belongs(s.survey,s.field_id) || sources.some(entry=>!entry.file && entry.survey===s.survey))continue;
      add({...s,label:s.survey});
    }
    for(const run of missionsView.recordedRuns(plot).reverse()){
      if(missionReview && run.label.startsWith(missionReview.name+' · ') && run.points.length===points.length)continue;
      add({...run,simulated:true});
    }
    first.selectedIndex=sources.length?0:-1;
    second.value=alternative();
    setMode(compare);
  }
  $('openReplay').onclick=()=>open(false);
  $('openCompare').onclick=()=>open(true);
  $('closeDesk').onclick=()=>desk.close();
  desk.onclose=()=>{revision++;stop();};
  $('replayTab').onclick=()=>setMode(false);
  $('compareTab').onclick=()=>setMode(true);
  first.onchange=second.onchange=()=>update();
  $('swapPair').onclick=()=>{
    if(!second.value)return;
    [first.value,second.value]=[second.value,first.value];
    update();
  };
  $('sameBasis').onchange=()=>update(true);

  async function update(confirmed=false){
    const request=++revision;
    stop();
    $('deskBody').hidden=$('pairConfirm').hidden=true;
    if(!confirmed)$('sameBasis').checked=false;
    const a=sources[first.value],b=sources[second.value];
    $('storeSurvey').hidden=true;
    message('deskError');message('deskStatus');
    if(!a)return message('deskStatus',canImport?'本田暂无批次。导入一份采样日志，或完成一次巡田。':'本田暂无读数，请切换到试验田 01 查看示例。');
    if(comparison && (!b || a===b || (a.survey && a.survey===b.survey)))
      return message('deskStatus','请选择两次不同的巡田。可从数据回放导入另一批样本。');
    try{
      const left=await read(a);
      if(request!==revision)return;
      if(comparison){
        const right=await read(b);
        if(request!==revision)return;
        const missing=checkPair(left,right);
        $('pairConfirm').hidden=!missing;
        if(missing && !$('sameBasis').checked)return;
        if(offline && (!a.example || !b.example))throw Error('离线版仅支持两批内置试验田样本对比，请在本机平台计算其他批次。');
        const compute=s=>offline?preview(s.example):engine.analyze({points:s.points,config});
        const [baseline,revisit]=await Promise.all([compute(left),compute(right)]);
        if(request!==revision)return;
        drawDelta(baseline.cells,revisit.cells);
      }else{
        setupReplay(left.points);
        $('storeSurvey').hidden=!canImport || !a.file || a.saved;
      }
      $('deskMode').textContent=comparison?'含水率变化 · B − A':'探针落点 · 采样顺序';
      $('deskBadge').textContent=a.simulated?'模拟数据':'实测批次';
      $('deskBadge').classList.toggle('sim-badge',a.simulated);
      $('deskBody').hidden=false;
    }catch(e){
      if(request===revision)message('deskError',e.message);
    }
  }
  $('importSurvey').onclick=()=>{stop();$('surveyFile').click();};
  $('surveyFile').onchange=async e=>{
    const file=e.target.files[0];
    if(!file)return;
    e.target.value='';
    const request=++revision;
    stop();
    message('deskError');message('deskStatus');
    $('storeSurvey').hidden=true;
    try{
      if(file.size>1048576)throw Error('文件超过 1 MiB，请按巡田批次拆分。');
      const format=file.name.split('.').pop().toLowerCase();
      const text=new TextDecoder('utf-8',{fatal:true}).decode(await file.arrayBuffer());
      const batch=await api('replay/preview',{format,text});
      if(!desk.open || request!==revision)return;
      const item={...batch,label:'文件 · '+batch.survey,plot:plot.id,file:true,simulated:simulated(batch.points[0])};
      inspect(item,batch.points);
      const old=imports.findIndex(x=>x.survey===item.survey && x.plot===plot.id);
      if(old!==-1)imports.splice(old,1);
      imports.unshift(item);
      const id=add(item);
      if(comparison && sources[first.value]?.file && sources[first.value].survey!==item.survey)second.value=id;
      else{
        first.value=id;
        second.value=alternative();
      }
      await update();
      if(!comparison && $('deskBody').hidden===false && sources[first.value]===item)
        message('deskStatus','校验通过 · 已按采样时间排序，尚未写入数据库。');
    }catch(error){
      if(request===revision)message('deskError','未导入。'+error.message);
    }
  };
  $('storeSurvey').onclick=async()=>{
    const item=sources[first.value];
    if(!item?.file || !canImport || comparison || item.saved)return;
    const request=revision;
    $('storeSurvey').disabled=true;
    try{
      const reply=await api('points',{survey:item.survey,points:item.points});
      item.saved=true;
      if(request!==revision)return;
      $('storeSurvey').hidden=true;
      message('deskError');
      message('deskStatus','已保存「'+item.survey+'」 · 新增 '+reply.inserted+' 条，跳过重复 '+reply.duplicates+' 条。');
    }catch(e){if(request===revision)message('deskError',e.message);}
    finally{$('storeSurvey').disabled=false;}
  };
  $('downloadSurvey').onclick=()=>{
    const rows=['survey,id,time,x,y,moisture,simulated,field_id,depth_mm,calibration_id,device_id'];
    for(const p of demo)rows.push(['SIM-1213',p.id,p.time,p.x,p.y,p.moisture,true,'demo',150,'LAB-V1','SIM-01'].join(','));
    const link=document.createElement('a');
    link.href=URL.createObjectURL(new Blob(['\uFEFF'+rows.join('\r\n')],{type:'text/csv;charset=utf-8'}));
    link.download='Aqua-SIM-1213.csv';
    link.click();
    setTimeout(()=>URL.revokeObjectURL(link.href),1000);
  };

  function setupReplay(rows){
    timeline=surveyTimeline(rows);
    const {samples,times}=timeline;
    const positions=samples.map(p=>[600*p.x/plot.width,400*p.y/plot.height]);
    const grid=plot.tiles.map((v,i)=>v?
      '<rect x="'+(i%12*50+1)+'" y="'+(Math.floor(i/12)*50+1)+'" width="48" height="48" rx="5"/>':'').join('');
    const markers=positions.map(([x,y],i)=>'<circle cx="'+x+'" cy="'+y+'" r="6" data-step="'+i+'"/>').join('');
    $('samplingPlot').innerHTML='<g class="sample-grid">'+grid+'</g>'+
      '<polyline class="upcoming" points="'+positions.join(' ')+'"/><polyline id="pastTrack"/>'+
      '<g class="sample-dots">'+markers+'</g><g id="sampleFocus"><circle r="18"/><circle r="9"/></g>';
    timeline.positions=positions;
    index=-1;
    $('replaySeek').max=times.at(-1);
    $('replayLength').textContent=clock(times.at(-1));
    $('replaySeek').disabled=$('startReplay').disabled=times.at(-1)===0;
    go(0);
  }
  function go(i,ms=timeline.times[i]){
    const {samples,positions}=timeline;
    elapsed=ms;
    $('replaySeek').value=ms;
    $('replayTime').textContent=clock(ms);
    if(index===i)return;
    index=i;
    $('prevSample').disabled=i===0;
    $('nextSample').disabled=i===samples.length-1;
    $('pastTrack').setAttribute('points',positions.slice(0,i+1).join(' '));
    $('sampleFocus').setAttribute('transform','translate('+positions[i].join(' ')+')');
    $('samplingPlot').querySelectorAll('[data-step]').forEach((dot,n)=>dot.classList.toggle('seen',n<=i));
    const p=samples[i];
    $('stepLabel').textContent='采样 '+pad(i+1)+' / '+pad(samples.length);
    $('readVwc').innerHTML=fmt(p.moisture)+'<small>%</small>';
    const details=[['点位编号',p.id],['本地时间',new Date(p.time).toLocaleString('sv-SE')],
      ['X / Y',fmt(p.x)+' / '+fmt(p.y)+' m']];
    if(Number.isFinite(p.modules?.temperature))details.push(['温度',fmt(p.modules.temperature)+' °C']);
    if(p.modules?.depth_mm)details.push(['插深',p.modules.depth_mm+' mm']);
    facts('sampleFacts',details);
  }
  function stop(){
    cancelAnimationFrame(frame);
    frame=null;
    $('startReplay').innerHTML=icon('play')+'播放';
  }
  function tick(now){
    if(!desk.open || comparison || !frame)return stop();
    const end=timeline.times.at(-1);
    const ms=Math.min(end,elapsed+(now-previous)*Number($('replaySpeed').value));
    previous=now;
    go(atSurveyTime(timeline.times,ms),ms);
    if(ms>=end)stop();
    else frame=requestAnimationFrame(tick);
  }
  $('startReplay').onclick=()=>{
    if(frame)return stop();
    if(elapsed>=timeline.times.at(-1))go(0);
    previous=performance.now();
    $('startReplay').innerHTML=icon('pause')+'暂停';
    frame=requestAnimationFrame(tick);
  };
  $('samplingPlot').onclick=e=>{
    if(e.target.dataset.step!=null){stop();go(Number(e.target.dataset.step));}
  };
  $('prevSample').onclick=()=>{stop();go(index-1);};
  $('nextSample').onclick=()=>{stop();go(index+1);};
  $('replaySeek').oninput=e=>{
    stop();
    const ms=e.target.valueAsNumber;
    go(atSurveyTime(timeline.times,ms),ms);
  };

  function drawDelta(a,b){
    const delta=surveyDelta(a,b,plot.tiles);
    const {count,average,values,before,after}=delta;
    const number=n=>n.toLocaleString('zh-CN',{minimumFractionDigits:1,maximumFractionDigits:1,signDisplay:'exceptZero'});
    $('meanChange').textContent=count?number(average):'—';
    const volume=side=>waterVolume(side.liters);
    const total=plot.tiles.filter(Boolean).length;
    facts('pairFacts',[
      ['共同可估算',count+' / '+total+' 格'],
      ['高风险格',count?before.high+' → '+after.high:'—'],
      ['建议水量',count?volume(before)+' → '+volume(after)+' m³':'—']
    ]);
    $('compareNote').textContent=count?
      '按当前目标 '+fmt(config.target)+'% 和同一组决策参数重算。仅比较两次均可估算的 '+count+' 格，排除 '+(total-count)+' 格。点选分区查看两次估计值。':
      '两次巡田没有共同可估算的分区。请检查采样位置或补测，缺测格不计作零。';
    const map=$('deltaMap');
    map.replaceChildren();
    const select=i=>{
      map.querySelector('[aria-pressed=true]')?.setAttribute('aria-pressed','false');
      map.children[i].setAttribute('aria-pressed','true');
      const pair=[a[i],b[i]].map(c=>c.moisture==null?'缺测':fmt(c.moisture)+'%');
      $('cellChange').textContent=zone(i)+'　'+pair.join(' → ')+'　'+(values[i]==null?'无法对比':number(values[i])+' 个百分点');
    };
    let focus=plot.tiles.findIndex(Boolean);
    values.forEach((delta,i)=>{
      if(!plot.tiles[i]){map.append(document.createElement('span'));return;}
      const cell=document.createElement('button');
      const label=delta==null?'缺测':number(delta);
      cell.setAttribute('aria-label',zone(i)+' · '+label+(delta==null?'':' 个百分点'));
      cell.setAttribute('aria-pressed','false');
      cell.onclick=()=>select(i);
      if(delta==null)cell.className='gap-cell';
      else{
        const strength=Math.min(1,Math.abs(delta)/6);
        cell.style.backgroundColor=delta>=0?'rgba(23,112,94,'+(.09+.91*strength)+')':'rgba(203,87,36,'+(.09+.91*strength)+')';
        if(strength>.69)cell.style.color='white';
        cell.dataset.sign=delta>.049?'+':delta<-.049?'−':'·';
        cell.textContent=label;
        if(values[focus]==null || Math.abs(delta)>Math.abs(values[focus]))focus=i;
      }
      map.append(cell);
    });
    select(focus);
  }
}
