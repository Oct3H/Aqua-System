'use strict';
const test=require('node:test');
const assert=require('node:assert/strict');
const vm=require('node:vm');
const {readFileSync}=require('node:fs');
const lab={TextDecoder,TextEncoder};
// 仅绑定 app.js 的函数声明，不启动页面、存储或模拟车。
const stop={};
lab.stop=stop;
assert.throws(()=>vm.runInNewContext('throw stop;\n'+readFileSync(require.resolve('../app.js'),'utf8'),lab),e=>e===stop);
const bytes=text=>new TextEncoder().encode(text);
function cloud(input,extension='xyz'){
  const points=[];
  const data=typeof input==='string'?bytes(input):input;
  const count=lab.readCloud(data.buffer,extension,(x,y,z)=>points.push([x,y,z]));
  assert.equal(count,points.length);
  return points;
}
const header=(format,count=2)=>[
  'ply','format '+format+' 1.0','comment scan','element vertex '+count,
  'property float z','property uchar red','property double x','property int16 y',
  'element face 0','property list uchar int vertex_indices','end_header',''
].join('\r\n');

test('点云文本支持无表头、额外属性、指数、空行与带 BOM 的 XYZ 标题',()=>{
  assert.deepEqual(cloud('# scan\n.5\t-2 1e-1 0.8\n\n1 2 3 0.6'),[[.5,-2,.1],[1,2,3]]);
  assert.deepEqual(cloud('\uFEFFX,Y,Z,R,G,B\r\n0, 0, 1,255,0,0','csv'),[[0,0,1]]);
  assert.deepEqual(cloud('x y z\n1 2 0','txt'),[[1,2,0]]);
});

test('PLY ASCII 按属性名读取，顶点数量和属性数必须匹配',()=>{
  const h=header('ascii');
  assert.deepEqual(cloud(h+'3 120 1 2\n4 0 5 6\n','ply'),[[1,2,3],[5,6,4]]);
  for(const data of ['3 120 1 2','3 120 1 2\n4 1 2','3 120 1 2\n4 1 2 3\n4 1 2 3']){
    assert.throws(()=>cloud(h+data,'ply'));
  }
});

test('PLY 小端二进制支持非对齐属性，损坏或非有限坐标会被拒绝',()=>{
  const h=bytes(header('binary_little_endian',1));
  const data=new Uint8Array(h.length+15),view=new DataView(data.buffer,h.length);
  data.set(h);view.setFloat32(0,1.25,true);view.setUint8(4,10);view.setFloat64(5,4.5,true);view.setInt16(13,-2,true);
  assert.deepEqual(cloud(data,'ply'),[[4.5,-2,1.25]]);
  assert.throws(()=>cloud(data.slice(0,-1),'ply'),/长度|截断/);
  view.setFloat32(0,Infinity,true);
  assert.throws(()=>cloud(data,'ply'),/坐标|数值/);
});

test('点云拒绝缺列、空值、坏标头和超限输入',()=>{
  for(const text of ['', 'x,y,z','1,,3','1,2','3,0x10,4','NaN,3,7','1e900,3,7','x,z,q\n1,3,5','1 2 3\n2 4']){
    assert.throws(()=>cloud(text,'txt'));
  }
  const h=header('ascii',1);
  for(const bad of [h.replace('ascii','binary_big_endian'),h.replace('end_header',''),h.replace('float z','float x'),
    h.replace('float z','wat z'),h.replace('face 0','face 1'),h.replace('vertex 1','vertex 500001')]){
    assert.throws(()=>cloud(bad+'3 0 1 2\n','ply'));
  }
  assert.throws(()=>cloud('1 2 3','las'));
  assert.throws(()=>cloud(new Uint8Array(24*1024*1024+1)),/24/);
  assert.throws(()=>lab.readCloud(bytes('1 2 3\n'.repeat(500001)).buffer,'xyz',()=>{}),/50/);
});

const field={width:60,height:40,tiles:Array(96).fill(1)};
const convert=(text,f=field)=>lab.cloudGrid(bytes(text).buffer,'xyz',f);

test('模拟点云与已知曲面比较，滤除多数离群高低点，记录小孔插值',()=>{
  const {grid,preview}=convert(lab.exampleCloud(field));
  const {xs,ys,values,scan}=grid;
  assert.equal(xs[0],0);assert.equal(ys[0],0);assert.equal(xs.at(-1),60);assert.equal(ys.at(-1),40);
  assert.ok(scan.filled.length>0 && scan.filled.length<scan.nodes*.15);
  assert.ok(!('preview' in grid) && preview.length>0);
  let total=0;
  values.forEach((z,i)=>{
    const u=xs[i%xs.length]/60,v=ys[Math.floor(i/xs.length)]/40;
    total+=Math.abs(z-lab.exampleGround(u,v));
  });
  assert.ok(total/values.length<.035);
  lab.importedSurface(field,grid);
  const csv=lab.gridCSV(grid);
  const copy=lab.parseElevation(csv,field);
  assert.deepEqual(copy.values,values);
});
test('缺大片地面、未配准、只有几个孤点都不能生成整田',()=>{
  const xyz=lab.exampleCloud(field).split('\n').filter(l=>l && !l.startsWith('#'));
  assert.throws(()=>convert(xyz.filter(l=>parseFloat(l)<42).join('\n')),/覆盖|补扫/);
  assert.throws(()=>convert(xyz.filter(l=>Math.hypot(parseFloat(l)-30,parseFloat(l.split(' ')[1])-20)>7).join('\n')),/覆盖|补扫/);
  assert.throws(()=>convert('1000 2000 3\n1001 2001 4'),/坐标/);
  assert.throws(()=>convert('0 0 0\n60 40 0'),/点|补扫/);
});
test('异形田只看有效地块，水平面和真实零值保持不变',()=>{
  const f={...field,tiles:field.tiles.map((v,i)=>i<36 && i%12>=7?0:v)};
  const lines=[];
  for(let x=0;x<=120;x++)for(let y=0;y<=80;y++)if(x<=70||y>=30)lines.push([x/2,y/2,0].join(' '));
  const {grid}=convert(lines.join('\n'),f);
  assert.ok(grid.scan.nodes<grid.values.length);
  assert.ok(grid.values.every(z=>z===0));
  assert.equal(grid.scan.used,lines.length);
});

test('斜边田的轮廓外节点不计为漏扫',()=>{
  const boundary=lab.buildBoundary([[[0,7],[31,0],[55,10],[55,32],[43,42],[8,39],[0,25],[0,7]]]);
  const f={...boundary,boundary};
  const {grid}=convert(lab.exampleCloud(f),f);
  assert.ok(grid.scan.used<grid.scan.total);
  assert.ok(grid.scan.nodes<grid.values.length);
  for(const i of grid.scan.filled)assert.ok(lab.inside(f,{x:grid.xs[i%grid.xs.length],y:grid.ys[Math.floor(i/grid.xs.length)]}));
  lab.importedSurface(f,grid);
});

test('非零平地的插值不能制造浮点高差，导入和导出保持同一基准',()=>{
  const xyz=lab.exampleCloud(field).trim().split('\n').slice(1).map(row=>row.slice(0,row.lastIndexOf(' '))+' 1.1').join('\n');
  const {grid}=convert(xyz);
  assert.ok(grid.scan.filled.length);
  assert.ok(grid.values.every(v=>v===1.1));
  lab.parseElevation(lab.gridCSV(grid),field);
});
