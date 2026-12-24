// Exercise the extracted app with a temporary profile, without contacting a rover.
const assert = require('node:assert/strict');
const path = require('node:path');
const { _electron: electron } = require('playwright-core');

async function smoke() {
  const [folder, version] = process.argv.slice(2);
  const mac = process.platform === 'darwin';
  const executablePath = path.resolve(folder, mac
    ? 'Aqua System.app/Contents/MacOS/Aqua System'
    : 'Aqua System/Aqua System.exe');
  const profile = path.resolve(folder, 'test-profile');
  const desktop = await electron.launch({ executablePath, args: ['--user-data-dir=' + profile] });
  try {
    // Surface startup errors in CI instead of waiting for a modal dialog to be dismissed.
    desktop.on('console', message => {
      if (message.type() === 'error') console.error(message.text());
    });
    await desktop.evaluate(({ dialog }) => {
      dialog.showErrorBox = (title, message) => console.error(title, message);
    });
    const page = await desktop.firstWindow({ timeout: 45000 });
    await page.waitForSelector('#stats strong', { timeout: 15000 });
    assert.equal(await desktop.evaluate(({ app }) => app.getVersion()), version);
    assert.equal(await page.evaluate(() => typeof window.require), 'undefined');
    const rdk = await page.evaluate(() => fetch('/api/rdk').then(r => r.json()));
    assert.equal(rdk.enabled, true);
    assert.equal(rdk.state, 'idle');
    const status = await page.evaluate(async () => {
      const { port } = await fetch('/api/rover').then(r => r.json());
      return new Promise((resolve, reject) => {
        const socket = new WebSocket('ws://127.0.0.1:' + port + '/watch');
        const timeout = setTimeout(() => reject(Error('Missing rover status')), 5000);
        socket.onmessage = event => {
          clearTimeout(timeout);
          socket.close();
          resolve(JSON.parse(event.data).type);
        };
        socket.onerror = () => reject(Error('Rover WebSocket failed'));
      });
    });
    assert.equal(status, 'status');
    console.log('Aqua System', version, process.platform, 'UI, HTTP and WebSocket passed');
  } finally {
    await desktop.close();
  }
}

smoke().catch(error => {
  console.error(error);
  process.exitCode = 1;
});
