'use strict';
const test = require('node:test');
const assert = require('node:assert/strict');
const {readFileSync} = require('node:fs');
const vm = require('node:vm');

// app.js 是浏览器经典脚本。函数声明会提前绑定，首次访问界面时就停止，
// 不启动绘图、请求或模拟器。只拦截这个标记，其他初始化错误照常抛出。
const source = readFileSync(require.resolve('../app.js'), 'utf8');
function loadApp(storage = new Map()) {
  const beforeUI = new Error('UI initialization');
  const app = {
    location: new URL('http://127.0.0.1/'),
    URLSearchParams,
    localStorage: {
      getItem: key => storage.get(key) ?? null,
      setItem: (key, value) => storage.set(key, value)
    },
    document: {
      getElementById(id) {
        if (id === 'demoData') return {textContent: '{"defaults":{},"demo":[]}'};
        throw beforeUI;
      }
    }
  };
  assert.throws(() => vm.runInNewContext(source, app, {filename: 'app.js'}), e => e === beforeUI);
  return app;
}

const app = loadApp();

function field(options = {}) {
  return {width: 60, height: 40, tiles: Array(96).fill(5), stops: [], ...options};
}

test('田界 CSV 支持换行分环，平移后保留原点和扣除禁区的面积', () => {
  const csv = 'X,Y\r\n-10,4\r\n50,4\r\n50,44\r\n-10,44\r\n-10,4\r\n\r\n1,15\r\n2,15\r\n2,16\r\n1,16\r\n1,15';
  const boundary = app.buildBoundary(app.parseTrack(csv));
  assert.deepEqual([...boundary.origin], [-10, 4]);
  assert.equal(boundary.area, 2399);
  // 1 m² 的禁区未遮住格心，但整个相交格必须排除。
  assert.equal(boundary.tiles[26], 0);
  assert.equal(boundary.tiles.filter(Boolean).length, 95);
});

test('田界 CSV 缺数值时不把空白或非数字当成 0', () => {
  for (const row of ['1,', ',3', 'NaN,3', '2,3,4']) {
    assert.throws(() => app.parseTrack('x,y\n' + row), /第 2 行/);
  }
});

test('未闭合、自交、禁区接触外边界均拒绝建模', () => {
  const outer = [[0,0],[60,0],[60,40],[0,40],[0,0]];
  assert.throws(() => app.buildBoundary([outer.slice(0, -1)]), /未闭合/);
  assert.throws(() => app.buildBoundary([[[0,0],[60,40],[0,40],[60,0],[0,0]]]), /自交/);
  assert.throws(() => app.buildBoundary([outer, [[0,1],[5,2],[5,3],[0,1]]]), /禁区/);
});

test('L 形田界允许边缘读数，缺口内的读数不能计入', () => {
  const boundary = app.buildBoundary([[[0,0],[35,0],[35,15],[60,15],[60,40],[0,40],[0,0]]]);
  const plot = field({tiles: boundary.tiles, boundary});
  assert.equal(app.fieldArea(plot), 2025);
  assert.equal(app.inside(plot, {x:60, y:40}), true);
  assert.equal(app.inside(plot, {x:35, y:10}), true);
  assert.equal(app.inside(plot, {x:36, y:10}), false);
});

test('田外水量不计入合计，已估算的 0 L 和待补测格有区别', () => {
  const plot = field({tiles: Array(96).fill(0)});
  plot.tiles.fill(5, 0, 3);
  const result = {cells: Array.from({length:96}, (_,i) => ({liters: [50,0,null,300][i]}))};
  app.trimResult(result, plot);
  assert.equal(result.liters, 50);
  assert.equal(result.coverage, 2/3);
  assert.equal(result.cells[2].liters, null);
  assert.equal(result.cells[3].risk, 'outside');
});

test('A* 绕开禁行格，按实际宽高累计里程', () => {
  const route = app.plan(field({width:120, stops:[0,2], blocked:[1]}));
  assert.deepEqual([...route.path], [0,12,13,14,2]);
  assert.equal(route.meters, 30);
});

test('行末与下一行行首不相邻，禁行站点也不能到达', () => {
  const tiles = Array(96).fill(0);
  tiles[11] = tiles[12] = 5;
  assert.equal(app.plan(field({tiles, stops:[11,12]})), null);
  assert.equal(app.autoStops(field({tiles}), 'auto', 2), null);
  assert.equal(app.plan(field({stops:[0,1], blocked:[1]})), null);
});

test('相邻格心之间存在狭长缺口时，路线从缺口下方绕行', () => {
  const outline = [[0,0],[4,0],[4,6],[6,6],[6,0],[60,0],[60,40],[0,40],[0,0]];
  const boundary = app.buildBoundary([outline]);
  const route = app.plan(field({boundary, tiles:boundary.tiles, stops:[0,1]}));
  assert.deepEqual([...route.path], [0,12,13,1]);
});

test('自动扫行保留每段两端，经过所有可通行格且不经过禁行格', () => {
  const plot = field({blocked:[4,5,6]});
  const stops = app.autoStops(plot, 'row', 8);
  for (const end of [0,3,7,11]) assert.ok(stops.includes(end));
  const route = app.plan({...plot, stops});
  const visited = new Set(route.path);
  assert.equal(visited.size, 93);
  for (const cell of plot.blocked) assert.ok(!visited.has(cell));
});

test('自动方向按米数选择较短的扫行路线', () => {
  const plot = field({width:120});
  const meters = direction => app.plan({...plot, stops:app.autoStops(plot, direction, 4)}).meters;
  assert.ok(meters('column') < meters('row'));
  assert.equal(meters('auto'), meters('column'));
});

test('高程 CSV 可以乱序，双线性插值保留实测高度和物理单位', () => {
  const plot = field();
  const grid = app.parseElevation('x,y,z\n60,40,12\n0,0,2\n60,0,4\n0,40,6', plot);
  const surface = app.importedSurface(plot, grid);
  assert.equal(surface.z(60,40), 12);
  assert.equal(surface.z(30,20), 6);
  assert.equal(surface.z(15,10), 3.75);
});

test('高程数据重复、缺点、未覆盖画布或非有限值时不生成地形', () => {
  const parse = rows => app.parseElevation('x,y,z\n0,0,0\n0,40,2\n' + rows, field());
  assert.throws(() => parse('0,40,2'), /重复/);
  assert.throws(() => parse('60,40,3'), /缺点/);
  assert.throws(() => parse('59,0,2\n59,40,3'), /覆盖/);
  assert.throws(() => parse('60,40,1e400'), /三个数字/);
});

test('经过后续站点时不会提前采样，回放按停靠顺序累计', () => {
  const plot = field({stops:[0,2,1]});
  const course = app.missionCourse(plot, app.makeSurface(plot, 'flat'));
  assert.deepEqual(Array.from(course.stations, s => s.cell), [0,2,1]);
  const midway = app.missionFrame(course, 5 + 5 / 0.8);
  assert.equal(midway.phase, 'moving');
  assert.equal(midway.count, 1);
  const end = app.missionFrame(course, course.duration + 1);
  assert.equal(end.phase, 'done');
  assert.equal(end.count, 3);
  assert.equal(end.probe, 0);
});

test('模拟巡田里程计入高差，纵向显示倍率不影响物理距离', () => {
  const plot = field({stops:[0,1]});
  const course = app.missionCourse(plot, {z:x => x*12/5, exaggeration:3});
  assert.ok(Math.abs(course.meters - 13) < 1e-9);
});

test('旧版地块缺少可选字段仍能读回，其他页面的变更不会被覆盖', () => {
  const plot = field({id:'saved', name:'西田', survey:'', stops:[0,2]});
  const key = 'aqua.fields.v1';
  const storage = new Map([[key, JSON.stringify({active:plot.id, fields:[plot]})]]);
  const page = loadApp(storage);
  assert.equal(page.readBook().fields[0].id, plot.id);
  const changed = JSON.stringify({active:null, fields:[plot]});
  storage.set(key, changed);
  assert.throws(() => page.remember(plot), /其他页面/);
  assert.equal(storage.get(key), changed);
});

test('本地地块数据损坏时保留原文，不能用默认示例覆盖', () => {
  const key = 'aqua.fields.v1';
  const storage = new Map([[key, '{']]);
  const page = loadApp(storage);
  assert.throws(() => page.remember(null), /无法读取/);
  assert.equal(storage.get(key), '{');
});

test('补测只在未禁行的目标格停靠，途经普通田格不会误采样', () => {
  const plot = field({blocked:[1]});
  const targets = new Set([0,1,2,95]);
  const stops = app.autoStops(plot,'auto',1,targets);
  assert.deepEqual([...stops].sort((a,b)=>a-b), [0,2,95]);
  const route = app.plan({...plot,stops});
  assert.ok(!route.path.includes(1));
  assert.ok(route.path.length>stops.length);
  assert.equal(app.autoStops(plot,'auto',1,new Set([1])), null);
  assert.equal(app.autoStops(field({tiles:plot.tiles.map((v,i)=>i%12===1?0:v)}),'auto',1,targets), null);
});

test('水量展示统一换算为立方米，小额正值与零保持区别', () => {
  assert.equal(app.waterVolume(20588.9), '20.6');
  assert.equal(app.waterVolume(0), '0.0');
  assert.equal(app.waterVolume(1), '＜0.1');
  assert.equal(app.waterVolume(100), '0.1');
  assert.match(app.validation({mae:null}), /不足/);
  assert.match(app.validation({mae:0,mae_count:4,sites:5}), /0 个百分点.*4 \/ 5/);
});

test('同一地块沿用参数，独立批次和其他田地分开存储', () => {
  const plot = field({id:'west'});
  const key = app.configKey('a',plot);
  assert.equal(key, app.configKey('b',plot));
  assert.notEqual(key, app.configKey('a',field({id:'east'})));
  assert.notEqual(key, app.configKey('a',null));
  assert.notEqual(app.configKey('a',null), app.configKey('b',null));
  const cfg = {width:60,height:40,depth:200,rain:1,target:28,efficiency:.8};
  const storage = new Map([[key,JSON.stringify(cfg)]]);
  const page = loadApp(storage);
  assert.equal(page.savedConfig('b',plot).target, 28);
  storage.set(key,'{');
  assert.notEqual(page.savedConfig('b',plot).target, 28);
});

test('示范田预设与 CSV 的高差不超过一米，旧任务仍能按原地形回放', () => {
  const plot = field();
  const heights = app.parseElevation(app.elevationExample(plot),plot);
  const sample = app.importedSurface(plot,heights);
  assert.ok(sample.max-sample.min>=.5 && sample.max-sample.min<=1);
  for (const kind of ['rolling','ridge']) {
    const current = app.makeSurface(plot,kind);
    const old = app.makeSurface(plot,kind,Infinity);
    assert.ok(current.max-current.min>=.5 && current.max-current.min<=1);
    assert.ok(old.max-old.min>2);
  }
});
