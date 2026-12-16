'use strict';

const http = require('node:http');
const fs = require('node:fs');
const path = require('node:path');
const { fileURLToPath } = require('node:url');
const { randomUUID, timingSafeEqual } = require('node:crypto');
const { WebSocket, WebSocketServer } = require('ws');

const ownerMethods = new Map([
  ['settings.describe', 'settings/describe'],
  ['settings.update', 'settings/update'],
  ['credentials.set', 'credentials/set'],
  ['workspace.create', 'workspace/create'],
  ['workspace.rename', 'workspace/rename'],
  ['workspace.delete', 'workspace/delete'],
  ['workspace.insertBefore', 'workspace/insertBefore'],
  ['workspace.archiveSession', 'workspace/archiveSession'],
  ['workspace.unarchiveSession', 'workspace/unarchiveSession'],
  ['workspace.pinSession', 'workspace/pinSession'],
  ['workspace.unpinSession', 'workspace/unpinSession'],
  ['skill.list', 'skills/list'],
  ['agentPreset.list', 'agentPresets/list'],
  ['agentPreset.select', 'agentPresets/select'],
  ['session.projections', 'session/projections'],
  ['attachment.upload', 'fileUploads/upload'],
  ['web.listProviders', 'web/listProviders'],
  ['pluginInventory.list', 'pluginInventory/list'],
  ['pluginInventory.setEnabled', 'pluginInventory/setEnabled'],
  ['goal.edit', 'goals/edit'],
  ['goal.pause', 'goals/pause'],
  ['goal.resume', 'goals/resume'],
  ['goal.clear', 'goals/clear'],
]);

function ownerArguments(endpoint, args) {
  if (endpoint === 'fileUploads/upload') {
    const { sessionId: agentId, data, name } = args;
    return { agentId, request: { data, name } };
  }
  if (endpoint.startsWith('workspace/') || endpoint === 'skills/list' || endpoint === 'session/projections') {
    return { request: args };
  }
  if (endpoint.startsWith('goals/')) {
    const { sessionId: agentId, ref, objective } = args;
    return endpoint === 'goals/edit' ? { agentId, ref, request: { objective } } : { agentId, ref };
  }
  return args;
}

function isAuthorized(request, secret) {
  const actual = Buffer.from(request.headers.authorization ?? '');
  const expected = Buffer.from(`Bearer ${secret}`);
  return actual.length === expected.length && timingSafeEqual(actual, expected);
}

async function createLocalProject(origin, cookie, title) {
  if (typeof title !== 'string' || !title.trim() || title.trim().length > 60) throw new Error('请输入 1 到 60 字的项目名称');
  const root = await fs.promises.realpath(process.cwd());
  const projects = path.join(root, 'projects');
  await fs.promises.mkdir(projects, { recursive: true });
  if ((await fs.promises.realpath(projects)) !== projects) throw new Error('项目位置不可用');
  const folder = path.join(projects, randomUUID());
  await fs.promises.mkdir(folder);
  const call = async (endpoint, request) => {
    const response = await fetch(`${origin}/api/${endpoint}`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json', Cookie: cookie },
      body: JSON.stringify({ type: 'client-request', rpcId: randomUUID(), method: endpoint, payload: { args: { request } } }),
    });
    return (await response.json()).result;
  };
  const created = await call('workspace/create', { path: folder });
  if (!created?.ok) throw new Error('无法创建项目');
  const id = created.value.workspace.workspaceId;
  const renamed = await call('workspace/rename', { workspaceId: id, title: title.trim() });
  return renamed?.ok ? renamed.value : created.value;
}

function getOwnerCookie(launchUrl) {
  return new Promise((resolve, reject) => {
    const request = http.get(launchUrl, response => {
      response.resume();
      const cookie = response.headers['set-cookie']?.[0]?.split(';', 1)[0];
      if (response.statusCode !== 303 || !cookie) reject(new Error('DSH owner handshake failed.'));
      else resolve(cookie);
    });
    request.on('error', reject);
    request.setTimeout(15000, () => request.destroy(new Error('DSH owner handshake timed out.')));
  });
}

function proxyRpc(destination, body, headers, response) {
  const upstream = http.request(destination, { method: 'POST', headers }, result => {
    response.writeHead(result.statusCode ?? 502, { 'Content-Type': result.headers['content-type'] ?? 'application/json' });
    result.pipe(response);
  });
  upstream.setTimeout(45000, () => upstream.destroy(new Error('DSH request timed out.')));
  upstream.on('error', () => {
    if (!response.headersSent) response.writeHead(502);
    response.end();
  });
  upstream.end(body);
}

async function readArtifact(link, root) {
  if (typeof link !== 'string' || link.length > 4096) throw new Error('无效的文件链接');
  let target = link;
  if (link.startsWith('file://')) {
    target = fileURLToPath(link);
  } else {
    target = decodeURIComponent(link.replace(/^sandbox:/, ''));
    if (target.startsWith('/mnt/data/')) target = target.slice('/mnt/data/'.length);
  }
  function assertInside(candidate) {
    const relative = path.relative(root, candidate);
    if (!relative || path.isAbsolute(relative) || relative.split(path.sep).some(part => part.startsWith('.'))) {
      throw new Error('只能打开工作区内的文件');
    }
  }
  if (/^[\w+.-]+:/.test(target) && !path.isAbsolute(target)) throw new Error('不支持的链接类型');
  const requested = path.resolve(root, target);
  assertInside(requested);
  const real = await fs.promises.realpath(requested).catch(() => { throw new Error('没有找到这个工作区文件'); });
  assertInside(real);
  const file = await fs.promises.open(real, fs.constants.O_RDONLY | (fs.constants.O_NOFOLLOW ?? 0) |
    (fs.constants.O_NONBLOCK ?? 0));
  try {
    const info = await file.stat();
    if (!info.isFile()) throw new Error('当前链接指向的内容不是文件');
    if (info.size > 16 * 1024 * 1024) throw new Error('此文件超过 16 MB 的预览和另存上限');
    const buffer = Buffer.alloc(info.size);
    let offset = 0;
    while (offset < buffer.length) {
      const { bytesRead } = await file.read(buffer, offset, buffer.length - offset, offset);
      if (!bytesRead) throw new Error('文件正在变更，请稍后重试');
      offset += bytesRead;
    }
    return { name: path.basename(requested), size: info.size, data: buffer.toString('base64') };
  } finally {
    await file.close();
  }
}

async function listArtifacts(root) {
  const folders = [{ relative: '', depth: 0 }];
  const files = [];
  let visited = 0;
  while (folders.length > 0 && visited < 800) {
    const folder = folders.shift();
    const entries = await fs.promises.readdir(path.join(root, folder.relative), { withFileTypes: true }).catch(() => []);
    for (const entry of entries) {
      if (++visited > 800) break;
      if (entry.name.startsWith('.') || entry.name === 'node_modules') continue;
      if (!folder.relative && root === process.cwd() && entry.name === 'projects') continue;
      const relative = path.join(folder.relative, entry.name);
      if (entry.isDirectory() && folder.depth < 4) {
        folders.push({ relative, depth: folder.depth + 1 });
      } else if (entry.isFile()) {
        const stat = await fs.promises.lstat(path.join(root, relative)).catch(() => null);
        if (stat?.isFile()) files.push({ name: entry.name, path: relative.split(path.sep).join('/'),
          size: stat.size, modifiedAt: stat.mtimeMs });
      }
    }
  }
  return { files: files.sort((a, b) => b.modifiedAt - a.modifiedAt).slice(0, 120) };
}

async function artifactRoot(origin, cookie, sessionId) {
  const root = await fs.promises.realpath(process.cwd());
  if (typeof sessionId !== 'string' || !sessionId) return root;
  const baseline = await readWorkspaceBaseline(origin, cookie);
  const workspace = baseline.items?.find(row => row.sessionIds?.includes(sessionId));
  if (!workspace?.path) return root;
  const resolved = await fs.promises.realpath(workspace.path);
  const relative = path.relative(root, resolved);
  if (path.isAbsolute(relative) || relative.split(path.sep).some(segment => segment.startsWith('.'))) {
    throw new Error('只能打开手机项目内的文件');
  }
  return resolved;
}

function readWorkspaceBaseline(origin, cookie) {
  return new Promise((resolve, reject) => {
    const streamId = randomUUID().replaceAll('-', '');
    const socket = new WebSocket(origin.replace(/^http:/, 'ws:') + '/api/remote.mux', { headers: { Cookie: cookie } });
    const timer = setTimeout(() => finish(new Error('Workspace stream timed out.')), 10000);
    function finish(error, value) {
      clearTimeout(timer);
      if (socket.readyState === WebSocket.OPEN) socket.close();
      else if (socket.readyState === WebSocket.CONNECTING) socket.terminate();
      if (error) reject(error);
      else resolve(value);
    }
    socket.on('error', finish);
    socket.once('open', () => socket.send(JSON.stringify({ type: 'open', streamId,
      endpoint: 'workspace/follow', payload: { args: {} } })));
    socket.on('message', raw => {
      try {
        const frame = JSON.parse(String(raw));
        if (frame.streamId !== streamId) return;
        if (frame.type === 'item' && frame.value?.type === 'baseline') finish(null, frame.value.value);
        if (frame.type === 'error') finish(new Error('Could not open the DSH workspace stream.'));
      } catch (error) { finish(error); }
    });
  });
}

async function startTransport(launchUrl, secret, report = () => {}) {
  const cookie = await getOwnerCookie(launchUrl);
  const origin = launchUrl.origin;
  const downstream = new WebSocketServer({ noServer: true });
  const server = http.createServer(async (request, response) => {
    const route = request.url ?? '';
    if (!isAuthorized(request, secret)) { response.writeHead(401).end(); return; }
    if (request.method !== 'POST' || !/^\/api\/[A-Za-z.]+$/.test(route)) { response.writeHead(404).end(); return; }
    let payload = '';
    request.setEncoding('utf8');
    try {
      for await (const chunk of request) {
        payload += chunk;
        if (payload.length > 8 * 1024 * 1024) { response.writeHead(413).end(); return; }
      }
      const method = route.slice('/api/'.length);
      if (method === 'project.createLocal') {
        const { rpcId, payload: args } = JSON.parse(payload);
        let result;
        try {
          result = { ok: true, value: await createLocalProject(origin, cookie, args?.title) };
        } catch (error) {
          result = { ok: false, error: { code: 'project/unavailable', message: error.message } };
        }
        response.writeHead(200, { 'Content-Type': 'application/json' });
        response.end(JSON.stringify({ type: 'server-response', rpcId, result }));
        return;
      }
      if (method === 'artifact.read' || method === 'artifact.list') {
        const { rpcId, payload: args } = JSON.parse(payload);
        let result;
        try {
          const root = await artifactRoot(origin, cookie, args?.sessionId);
          result = { ok: true, value: method === 'artifact.read' ? await readArtifact(args?.link, root) : await listArtifacts(root) };
        } catch (error) {
          result = { ok: false, error: { code: 'artifact/unavailable',
            message: error.code ? '无法读取工作区里的文件' : error.message } };
        }
        response.writeHead(200, { 'Content-Type': 'application/json' });
        response.end(JSON.stringify({ type: 'server-response', rpcId, result }));
        return;
      }
      if (method === 'llm.providers') {
        const { rpcId } = JSON.parse(payload);
        const upstream = await fetch(`${origin}/api/settings/describe`, {
          method: 'POST', headers: { 'Content-Type': 'application/json', Cookie: cookie },
          body: JSON.stringify({ type: 'client-request', rpcId, method: 'settings/describe', payload: { args: {} } }),
        });
        const envelope = await upstream.json();
        if (envelope.result?.ok) {
          const active = envelope.result.value?.namespaces?.some(section => section.ns === 'llm-deepseek') === true;
          envelope.result.value = { providers: [{ provider: 'deepseek-official', settingsNs: 'llm-deepseek', active }] };
        }
        response.writeHead(upstream.status, { 'Content-Type': 'application/json' });
        response.end(JSON.stringify(envelope));
        return;
      }
      if (method === 'workspace.list') {
        const { rpcId } = JSON.parse(payload);
        const value = await readWorkspaceBaseline(origin, cookie);
        response.writeHead(200, { 'Content-Type': 'application/json' });
        response.end(JSON.stringify({ type: 'server-response', rpcId, result: { ok: true, value } }));
        return;
      }
      if (method === 'credentials.describe') {
        const legacy = JSON.parse(payload);
        const upstream = await fetch(`${origin}/api/credentials/describe`, {
          method: 'POST',
          headers: { 'Content-Type': 'application/json', Cookie: cookie },
          body: JSON.stringify({ ...legacy, method: 'credentials/describe', payload: { args: legacy.payload ?? {} } }),
        });
        const envelope = await upstream.json();
        if (envelope.result?.ok) envelope.result.value = { credentials: envelope.result.value };
        response.writeHead(upstream.status, { 'Content-Type': 'application/json' });
        response.end(JSON.stringify(envelope));
        return;
      }
      const ownerMethod = ownerMethods.get(method);
      if (ownerMethod) {
        const legacy = JSON.parse(payload);
        const args = legacy.payload ?? {};
        const body = JSON.stringify({ ...legacy, method: ownerMethod, payload: { args: ownerArguments(ownerMethod, args) } });
        proxyRpc(`${origin}/api/${ownerMethod}`, body, { 'Content-Type': 'application/json', Cookie: cookie }, response);
      } else {
        proxyRpc(`${origin}/puretalk/proxy/${method}`, payload,
          { 'Content-Type': 'application/json', 'X-API-Key': secret, Cookie: cookie }, response);
      }
    } catch {
      if (!response.headersSent) response.writeHead(400);
      response.end();
    }
  });
  server.on('upgrade', (request, socket, head) => {
    if (!isAuthorized(request, secret) || !['/api/events.mux', '/api/events.host'].includes(request.url)) {
      socket.end('HTTP/1.1 401 Unauthorized\r\nConnection: close\r\n\r\n');
      return;
    }
    // The facade sends both host projections and conversation frames on its mux.
    // The legacy client also opens a second connection as a readiness check.
    if (request.url === '/api/events.host') {
      downstream.handleUpgrade(request, socket, head, client => client.on('error', () => client.terminate()));
      return;
    }
    downstream.handleUpgrade(request, socket, head, client => {
      const upstream = new WebSocket(origin.replace(/^http:/, 'ws:') + '/puretalk/events.mux', {
        headers: { 'X-API-Key': secret, Cookie: cookie }, handshakeTimeout: 8000,
      });
      upstream.on('error', error => {
        report(`DSH mux connection error: ${error.code ?? error.message}`);
        client.close(1011, 'Local DSH stream error');
      });
      upstream.once('open', () => report('DSH mux connected'));
      client.on('error', () => upstream.terminate());
      upstream.on('message', (frame, isBinary) => {
        if (client.readyState === WebSocket.OPEN) client.send(frame, { binary: isBinary });
      });
      upstream.once('close', () => client.close());
      client.once('close', () => upstream.terminate());
    });
  });
  await new Promise((resolve, reject) => {
    server.once('error', reject);
    server.listen(0, '127.0.0.1', resolve);
  });
  return server.address().port;
}

module.exports = { startTransport };
