// Only disposable, loopback-only UI fixtures. Never attach to a running workspace.
'use strict';
const net = require('node:net');
const path = require('node:path');
const {spawn} = require('node:child_process');

const root = path.resolve(__dirname, '..');
const python = process.env.LEAFLOOM_TEST_PYTHON ||
  path.join(root, '.venv', process.platform === 'win32' ? 'Scripts/python.exe' : 'bin/python');

async function port() {
  return new Promise((resolve, reject) => {
    const server = net.createServer();
    server.once('error', reject);
    server.listen(0, '127.0.0.1', () => {
      const value = server.address().port;
      server.close(() => resolve(value));
    });
  });
}

async function fixture(script, variable, extras = {}) {
  const number = await port();
  if (number === 18080) throw Error('Refusing the default user service port');
  const child = spawn(python, ['-u', 'tests/' + script + '_server.py', 'vault_rag/static'], {
    cwd: root, env: {...process.env, [variable]: String(number), ...extras}, stdio: ['ignore', 'pipe', 'inherit'],
  });
  let logs = '';
  child.stdout.on('data', data => logs += data);
  try {
    for (let attempt = 0; attempt < 300; attempt++) {
      if (child.exitCode !== null) throw Error(script + ' fixture exited');
      const row = logs.split('\n').find(line => line.startsWith('{"fixture": true'));
      if (row) {
        const info = JSON.parse(row);
        if (info.ui !== 'http://127.0.0.1:' + number) throw Error('Unexpected fixture origin');
        try {
          const result = await fetch(info.ui);
          if (result.ok) return {ui: info.ui, close: () => child.kill()};
        } catch { /* The fixture announces its address before uvicorn binds. */ }
      }
      await new Promise(resolve => setTimeout(resolve, 100));
    }
    throw Error('Timed out starting ' + script);
  } catch (error) {
    child.kill();
    throw error;
  }
}

module.exports = {root, python, port, fixture};
