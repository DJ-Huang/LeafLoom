// Only disposable, loopback-only UI fixtures. Never attach to a running workspace.
'use strict';
const net = require('node:net');
const fs = require('node:fs');
const os = require('node:os');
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
  // Uvicorn can re-raise the termination signal before Python's
  // TemporaryDirectory cleanup. Scope even an interrupted media test to a
  // private directory created here, not a path returned by the server.
  const temp = fs.mkdtempSync(path.join(os.tmpdir(), 'leafloom-audit-'));
  const cleanup = () => fs.rmSync(temp, {recursive: true, force: true, maxRetries: 4, retryDelay: 100});
  let child;
  try {
    child = spawn(python, ['-u', 'tests/' + script + '_server.py', 'vault_rag/static'], {
      cwd: root, stdio: ['ignore', 'pipe', 'inherit'],
      env: {...process.env, [variable]: String(number), ...extras, TMPDIR: temp, TMP: temp, TEMP: temp},
    });
  } catch (error) {
    cleanup();
    throw error;
  }
  let launchError;
  child.once('error', error => { launchError = error; });
  const closed = new Promise(resolve => child.once('close', resolve));
  const close = async () => {
    if (child.pid && !child.killed && child.exitCode === null) child.kill();
    const limit = setTimeout(() => {
      if (child.pid && child.exitCode === null && !child.signalCode) child.kill('SIGKILL');
    }, 5000);
    try {
      await closed;
    } finally {
      clearTimeout(limit);
      cleanup();
    }
  };
  let logs = '';
  child.stdout.on('data', data => logs += data);
  try {
    for (let attempt = 0; attempt < 300; attempt++) {
      if (launchError) throw launchError;
      if (child.exitCode !== null) throw Error(script + ' fixture exited');
      const row = logs.split('\n').find(line => line.startsWith('{"fixture": true'));
      if (row) {
        const info = JSON.parse(row);
        if (info.ui !== 'http://127.0.0.1:' + number) throw Error('Unexpected fixture origin');
        try {
          const result = await fetch(info.ui);
          if (result.ok) return {ui: info.ui, close};
        } catch { /* The fixture announces its address before uvicorn binds. */ }
      }
      await new Promise(resolve => setTimeout(resolve, 100));
    }
    throw Error('Timed out starting ' + script);
  } catch (error) {
    await close();
    throw error;
  }
}

module.exports = {root, python, port, fixture};
