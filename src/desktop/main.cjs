'use strict';
const {app, BrowserWindow, Menu, dialog} = require('electron');
const {spawn, execFile} = require('node:child_process');
const {createInterface} = require('node:readline');
const path = require('node:path');

app.setName('Aqua System');
const mac = process.platform === 'darwin';
const python = path.join(process.resourcesPath, 'python', mac ? 'bin/python3.13' : 'python.exe');
const data = app.getPath('userData');
const args = ['-I', '-B', '-u', '-X', 'utf8', path.join(__dirname, 'desktop', 'service.py'), data];
let backend, win, quitting = false;

function pair() {
  dialog.showOpenDialog(win, {
    title:'导入小车配对文件', properties:['openFile','showHiddenFiles'],
    filters:[{name:'RDK X5',extensions:['json']}]
  }).then(({filePaths,canceled})=>{
    if(canceled || quitting)return;
    execFile(python,[...args,'--pair',filePaths[0]],{windowsHide:true,timeout:10000}, error=>{
      if(quitting)return;
      dialog.showMessageBox(win, {
        type:error?'error':'info',title:app.name,
        message:error?'无法导入配对文件':'已导入小车配对信息',
        detail:error?'请使用只含 host、user 和 fingerprint 的 JSON 文件。请勿填写密码。':'下次连接时生效。连上小车 Wi-Fi 后，请在「设置 → 巡田设备」点击「连接小车」。'
      });
    });
  });
}

function start(info) {
  const origin='http://127.0.0.1:'+info.port;
  const socket='ws://127.0.0.1:'+info.ws+'/watch';
  win=new BrowserWindow({
    title:app.name, show:false, width:1380, height:940, minWidth:780, minHeight:600,
    backgroundColor:'#f2f5f0', autoHideMenuBar:!mac,
    ...(mac?{titleBarStyle:'hiddenInset'}:{}),
    webPreferences:{sandbox:true, nodeIntegration:false, contextIsolation:true, webSecurity:true}
  });
  const page=win.webContents;
  page.setWindowOpenHandler(()=>({action:'deny'}));
  page.on('will-navigate',(event,url)=>{ if(new URL(url).origin!==origin)event.preventDefault(); });
  page.session.setPermissionRequestHandler((_web,_perm,reply)=>reply(false));
  page.session.setPermissionCheckHandler(()=>false);
  // Only the private services announced over this child's pipe receive the session token.
  page.session.webRequest.onBeforeSendHeaders((request,reply)=>{
    const headers=request.requestHeaders;
    if(request.url.startsWith(origin+'/') || request.url===socket)headers['X-Aqua-Desktop']=info.token;
    reply({requestHeaders:headers});
  });
  Menu.setApplicationMenu(Menu.buildFromTemplate([
    ...(mac?[{role:'appMenu'}]:[]),
    {label:'文件',submenu:[
      {label:'导入小车配对文件…',accelerator:'CmdOrCtrl+Shift+O',click:pair},
      {type:'separator'}, {role:'close',label:'关闭窗口'}
    ]},
    {label:'编辑',submenu:['undo','redo','cut','copy','paste','selectAll'].map(role=>({role}))},
    {label:'视图',submenu:['resetZoom','zoomIn','zoomOut','togglefullscreen'].map(role=>({role}))}
  ]));
  win.once('ready-to-show',()=>win.show());
  win.on('closed',()=>{win=null;app.quit();});
  win.loadURL(origin+'/').catch(()=>fail('未能打开巡田界面，请重新启动应用。'));
}

function fail(message) {
  if(quitting)return;
  dialog.showErrorBox(app.name,message);
  app.quit();
}

if(!app.requestSingleInstanceLock()){
  app.quit();
}else{
  app.on('second-instance',()=>{
    if(win?.isMinimized())win.restore();
    win?.show();win?.focus();
  });
  app.on('before-quit',event=>{
    quitting=true;
    if(!backend?.pid || backend.exitCode!==null || backend.signalCode)return;
    event.preventDefault();
    if(backend.stdin.writableEnded)return;
    backend.stdin.end();
    const timeout=setTimeout(()=>backend.kill(),8000);
    backend.once('exit',()=>{clearTimeout(timeout);app.quit();});
  });
  app.whenReady().then(()=>{
    backend=spawn(python,args,{windowsHide:true,stdio:['pipe','pipe','ignore']});
    backend.stdin.on('error',()=>{});
    backend.on('error',()=>fail('无法启动内置服务。请完整解压应用后重试。'));
    backend.on('exit',()=>fail('本地服务已退出。请检查数据目录和本机端口 47831 是否可用。'));
    const timeout=setTimeout(()=>fail('本地服务启动超时，请重新打开应用。'),30000);
    createInterface({input:backend.stdout}).once('line',line=>{
      clearTimeout(timeout);
      if(quitting)return;
      try{start(JSON.parse(line));}catch{fail('无法初始化桌面窗口。请检查应用是否完整。');}
    });
  });
}
