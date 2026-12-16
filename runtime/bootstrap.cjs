'use strict';

const fs = require('node:fs');
const path = require('node:path');
const net = require('node:net');
const { randomBytes } = require('node:crypto');
const { pathToFileURL } = require('node:url');

const runtimeDataPath = process.argv[2];
const startupFile = path.join(runtimeDataPath, 'startup.json');

function publishStartup(payload) {
  fs.writeFileSync(`${startupFile}.tmp`, JSON.stringify(payload), { mode: 0o600 });
  fs.renameSync(`${startupFile}.tmp`, startupFile);
}

async function reserveStartupPort() {
  const server = net.createServer();
  await new Promise((resolve, reject) => {
    server.once('error', reject);
    server.listen(0, '127.0.0.1', resolve);
  });
  const port = server.address().port;
  await new Promise((resolve, reject) => server.close(error => error ? reject(error) : resolve()));
  return port;
}

async function main() {
  process.env.DSH_HOME = path.join(runtimeDataPath, 'profile');
  process.env.DSH_TELEMETRY_DISABLED = '1';
  process.env.DSHM_NATIVE_LIBS = '/data/storage/el1/bundle/libs/arm64';
  const workspace = path.join(runtimeDataPath, 'workspace');
  fs.mkdirSync(workspace, { recursive: true, mode: 0o700 });
  process.chdir(workspace);
  const port = await reserveStartupPort();
  const transportKey = randomBytes(32).toString('hex');

  // The official Web host announces a process token. Keep the URL inside the app sandbox.
  const log = console.log;
  console.log = function (message, ...args) {
    if (typeof message !== 'string' || !message.startsWith('dsh web: http')) {
      return log.call(this, message, ...args);
    }
    const address = new URL(message.slice('dsh web: '.length));
    const token = address.searchParams.get('token');
    if (address.hostname === '127.0.0.1' && Number(address.port) === port && token) {
      require('./transport.cjs').startTransport(address, transportKey, summary => {
        fs.writeFileSync(path.join(runtimeDataPath, 'transport-status.txt'), summary, { mode: 0o600 });
      })
        .then(clientPort => publishStartup({ port: clientPort, token: transportKey }))
        .catch(error => publishStartup({ error: error.message }));
    }
  };

  const compat = require('./compat/jitless-env.cjs');
  compat.installWorkerEnvironment(undefined, { libsDir: process.env.DSHM_NATIVE_LIBS });
  fs.mkdirSync(process.env.DSH_HOME, { recursive: true, mode: 0o700 });
  const instructions = path.join(__dirname, 'reply-components.md');
  const userInstructions = path.join(process.env.DSH_HOME, 'AGENTS.md');
  try {
    fs.copyFileSync(instructions, userInstructions, fs.constants.COPYFILE_EXCL);
  } catch (error) {
    if (error.code !== 'EEXIST') throw error;
    const bundled = fs.readFileSync(instructions, 'utf8');
    const installed = fs.readFileSync(userInstructions, 'utf8').trimEnd();
    const previousDefaults = ['## 给用户提供文件', '## 原位图表与练习', '## 讲解与随堂练习']
      .map(heading => bundled.replace(/\r\n/g, '\n').split('\n' + heading)[0].trimEnd());
    const normalized = installed.replace(/\r\n/g, '\n');
    const previous103 = require('node:crypto').createHash('sha256').update(normalized).digest('hex') ===
      '3bf499d65da6f6a667d1f812300598814dfabb6661798a296c0ef7a973226892';
    if (installed !== bundled.trimEnd() && (previous103 || previousDefaults.includes(normalized))) {
      fs.writeFileSync(userInstructions, bundled);
    }
  }
  const patchFile = path.join(process.env.DSH_HOME, 'puretalk.patch.yml');
  const patch = fs.readFileSync(path.join(__dirname, 'mobile.patch.yml'), 'utf8');
  const facadeUrl = pathToFileURL(require.resolve('ohdsh-api-facade')).href;
  const configuredPatch = patch
    .replace('__PURETALK_FACADE_URL__', JSON.stringify(facadeUrl))
    .replace('__PURETALK_TRANSPORT_KEY__', transportKey);
  fs.writeFileSync(patchFile, configuredPatch, { mode: 0o600 });

  const entry = path.join(__dirname, 'node_modules/@deepseek-ai/dsh/lib/bin.js');
  const { runCli } = await import(pathToFileURL(entry));
  process.argv = [process.execPath, entry, '--profile', 'web', '--patch', patchFile,
    '--host', '127.0.0.1', '--port', String(port), '--no-open'];
  // A CLI failure must return to the app's startup screen instead of exiting the app process.
  process.exit = code => { throw new Error(`DSH stopped (${code ?? 0})`); };
  await runCli();
}

main().catch(error => {
  const message = String(error?.message ?? error).replace(/token=[^\s&]+/gi, 'token=[redacted]').slice(0, 400);
  publishStartup({ error: message });
});
