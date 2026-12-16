'use strict';

const assert = require('node:assert/strict');
const { spawn } = require('node:child_process');
const fs = require('node:fs/promises');
const http = require('node:http');
const path = require('node:path');
const { pathToFileURL } = require('node:url');
const { setTimeout: pause } = require('node:timers/promises');

async function checkProviderProbe(staging) {
  const { testProvider } = await import(pathToFileURL(path.join(staging, 'node_modules/ohdsh-api-facade/lib/puretalk.js')));
  const address = 'https://test.invalid/v1';
  const saved = { baseURL: address, apiKeyEnv: 'PURETALK_TEST_KEY' };
  const probe = { address, model: 'test-id', key: 'synthetic-probe-key' };
  let requests = 0;
  const mock = async (url, request) => {
    requests++;
    assert.equal(url, address + '/chat/completions');
    assert.equal(request.redirect, 'error');
    assert.equal(request.headers.Authorization, 'Bearer ' + probe.key);
    assert.deepEqual(JSON.parse(request.body), {
      model: probe.model, messages: [{ role: 'user', content: 'Hi' }], max_tokens: 1, stream: false,
    });
    return Response.json({ choices: [{ message: { role: 'assistant', content: 'Hi' } }] });
  };
  const resolve = async ref => {
    assert.equal(ref, saved.apiKeyEnv);
    return { value: probe.key };
  };
  assert.equal(await testProvider(probe, undefined, undefined, mock), 'ok');
  assert.equal(await testProvider({ ...probe, key: '' }, saved, resolve, mock), 'ok');
  assert.equal(await testProvider({ ...probe, address: 'https://other.invalid', key: '' }, saved, resolve, mock), 'key');
  assert.equal(requests, 2);
  assert.equal(await testProvider({ ...probe, official: true }, undefined, undefined, async (url, options) => {
    assert.equal(url, 'https://api.deepseek.com/anthropic/v1/messages');
    assert.equal(options.headers['x-api-key'], probe.key);
    assert.deepEqual(JSON.parse(options.body), { model: probe.model, messages: [{ role: 'user', content: 'Hi' }],
      max_tokens: 1, stream: false });
    return Response.json({ role: 'assistant' });
  }), 'ok');
  for (const [status, result] of [[401, 'auth'], [403, 'auth'], [404, 'model'], [429, 'quota'], [503, 'service']]) {
    const statusCode = await testProvider(probe, undefined, undefined,
      async () => Response.json({ error: { code: 'model_not_found', message: probe.key } }, { status }));
    assert.equal(statusCode, result);
  }
  assert.equal(await testProvider(probe, undefined, undefined, async () => { throw new Error(probe.key); }), 'network');
  assert.equal(await testProvider(probe, undefined, undefined, async () => Response.json({})), 'invalid');
  console.log('Provider probe: minimal body, saved endpoint binding and error categories passed.');
}

async function check() {
  const pinned = require('./package.json').dependencies['@deepseek-ai/dsh'];
  const staging = path.resolve(process.argv[2] ?? path.join(__dirname, '../../.hvigor', 'local-dsh-' + pinned));
  assert.equal(JSON.parse(await fs.readFile(path.join(staging, 'node_modules/@deepseek-ai/dsh/package.json'), 'utf8')).version,
    pinned, 'Test runtime does not match the DSH version in package.json');
  await checkProviderProbe(staging);
  // The application stores its user profile alongside the extracted package.
  const data = await fs.mkdtemp(path.join(path.dirname(staging), 'host-test-'));
  const startup = path.join(data, 'startup.json');
  const server = spawn(process.execPath, ['--jitless', '--expose-internals', path.join(staging, 'bootstrap.cjs'), data],
    { env: { ...process.env, DSH_TELEMETRY_DISABLED: '1' }, stdio: ['ignore', 'ignore', 'pipe'] });
  let errors = '';
  server.stderr.on('data', chunk => { errors = (errors + chunk).slice(-3000); });
  const dummyValue = 'puretalk-local-smoke-test-value';
  const readPrompt = 'Read the synthetic artifact using a tool.';
  const fixedProjectReference = 'Synthetic project-only reference 73b41';
  const projectPrompt = 'Estimate the score for the handwritten answer in this attachment. History-H891';
  const gradeReply = 'The chain rule is missing a factor.\n\n```puretalk\n' + JSON.stringify({
    id: 'mock-grade', type: 'grade', version: 1, actions: ['inspect-local'], fallback: 'Estimated score 7/10.',
    data: { title: 'Chain rule', question: 'Differentiate (3x+1)².', score: 7, maxScore: 10,
      rationale: 'Outer derivative is correct.', errorStep: 'Multiply by 3 in the second step.',
      followUp: 'Differentiate (4x+1)².' },
  }) + '\n```';
  const outbound = [];
  let fixtureReply;
  let offline = false;
  const retryText = 'Summarize this attachment after network recovery.';
  const lessonQueries = ['为什么局部极大值不一定是最大值？讲完考我一道。', '某处比附近都高，怎么还会有更高的点？解释完给我一个小测。'];
  const lesson = '比较范围不同。局部只与附近比较，全局要比较整个定义域。\n' +
    '```puretalk\n{"type":"plot","version":1,"id":"peaks1","actions":["inspect-local"],"data":{"title":"两个峰","description":"调高右峰观察左峰","kind":"function","function":"double-peak","from":-4,"to":4}}\n```\n' +
    '把右峰调高后观察左峰。\n```puretalk\n{"type":"quiz","version":1,"id":"quiz1","actions":["answer-local"],"data":{"title":"小测","questions":[{"id":"q1","kind":"single","prompt":"较低的峰仍可能是局部极大值吗？","options":[{"id":"yes","label":"可能"},{"id":"no","label":"不可能"}],"answers":["yes"],"explanation":"只需比附近高。"}]}}\n```';
  let mux;
  const mock = http.createServer((request, response) => {
    if (request.method !== 'POST' || request.url !== '/v1/chat/completions' ||
        request.headers.authorization !== `Bearer ${dummyValue}`) {
      response.writeHead(401).end();
      return;
    }
    let body = '';
    request.setEncoding('utf8');
    request.on('data', chunk => { body += chunk; });
    request.on('end', () => mockCompletion(JSON.parse(body), response));
  });
  function mockCompletion(request, response) {
    const messages = JSON.stringify(request.messages);
    outbound.push(messages);
    if (offline && messages.includes(retryText) && messages.includes('image_url')) {
      response.destroy();
      return;
    }
    response.writeHead(200, { 'Content-Type': 'text/event-stream' });
    const delta = { id: 'puretalk-smoke', object: 'chat.completion.chunk', created: 1, model: 'custom-smoke' };
    const lastContent = request.messages.at(-1)?.content;
    if (lastContent === readPrompt || (Array.isArray(lastContent) && lastContent.some(block => block.text === readPrompt))) {
      response.end(`data: ${JSON.stringify({ ...delta, choices: [{ index: 0, delta: {
        role: 'assistant', tool_calls: [{ index: 0, id: 'call_puretalk_read', type: 'function',
          function: { name: 'read', arguments: JSON.stringify({ file_path: 'Example artifact.md' }) } }],
      }, finish_reason: 'tool_calls' }] })}\n\ndata: [DONE]\n\n`);
      return;
    }
    response.write(`data: ${JSON.stringify({ ...delta, choices: [{ index: 0,
      delta: { role: 'assistant', reasoning_content: 'Synthetic public reasoning.' }, finish_reason: null }] })}\n\n`);
    const reply = fixtureReply && messages.includes('讲解与随堂练习') ? fixtureReply :
      messages.includes(projectPrompt) && messages.includes('image_url') ? gradeReply : 'Custom provider reached.';
    setTimeout(() => {
      response.write(`data: ${JSON.stringify({ ...delta, choices: [{ index: 0,
        delta: { content: reply }, finish_reason: null }] })}\n\n`);
      setTimeout(() => response.end(`data: ${JSON.stringify({ ...delta,
        choices: [{ index: 0, delta: {}, finish_reason: 'stop' }], usage: {
          prompt_tokens: 32, completion_tokens: 4, total_tokens: 36,
          prompt_tokens_details: { cached_tokens: 16 } } })}\n\ndata: [DONE]\n\n`), 300);
    }, 300);
  }
  try {
    await new Promise((resolve, reject) => {
      mock.once('error', reject);
      mock.listen(0, '127.0.0.1', resolve);
    });
    for (let i = 0; i < 150; i++) {
      const raw = await fs.readFile(startup, 'utf8').catch(error => {
        if (error.code === 'ENOENT') return '';
        throw error;
      });
      if (raw) {
        const status = JSON.parse(raw);
        assert.equal(status.error, undefined, `${status.error ?? ''}\n${errors}`);
        const origin = `http://127.0.0.1:${status.port}`;
        async function call(method, payload = {}) {
          const rpc = await fetch(`${origin}/api/${method}`, {
            method: 'POST',
            headers: { 'Content-Type': 'application/json', Authorization: `Bearer ${status.token}` },
            body: JSON.stringify({ type: 'client-request', rpcId: 'local-smoke', method, payload }),
          });
          assert.equal(rpc.status, 200, `${method} failed (${rpc.status})`);
          const result = await rpc.json();
          assert.equal(result.result?.ok, true, `${method}: ${JSON.stringify(result.result)}`);
          return result.result.value;
        }
        for (const method of ['host.describe', 'session.list', 'workspace.list', 'llm.providers']) {
          await call(method);
        }
        const workspace = path.join(data, 'workspace');
        await fs.writeFile(path.join(workspace, 'Example artifact.md'), '# Local artifact\n');
        const artifact = await call('artifact.read', { link: 'sandbox:/mnt/data/Example%20artifact.md' });
        assert.equal(artifact.name, 'Example artifact.md');
        assert.equal(Buffer.from(artifact.data, 'base64').toString(), '# Local artifact\n');
        assert.ok((await call('artifact.list')).files.some(file => file.path === 'Example artifact.md'));
        await assert.rejects(call('artifact.read', { link: '../startup.json' }), /artifact\/unavailable/);
        await assert.rejects(call('artifact.read', { link: 'file:///etc/passwd' }), /artifact\/unavailable/);
        const settings = await call('settings.describe');
        assert.equal(settings.writable, true);
        const web = await call('web.listProviders');
        assert.ok(Array.isArray(web.search) && Array.isArray(web.fetch), 'Missing web provider catalogs');
        const inventory = await call('pluginInventory.list');
        assert.ok(inventory.entries.some(entry => entry.moduleName === '@deepseek-ai/dsh-api-settings-controller' &&
          entry.enabled && entry.fiberPhase === 'active'), 'The active settings controller was not listed in the plugin inventory');
        assert.ok(inventory.agentPresets.find(preset => preset.id === 'standard').rows.length > 0);
        const presets = await call('agentPreset.list');
        for (const id of ['standard', 'minimal', 'ptc', 'cordis']) {
          assert.ok(presets.presets.some(preset => preset.id === id));
        }
        const usablePreset = presets.presets.find(preset => preset.isDefault && !preset.broken);
        assert.ok(usablePreset, 'No default mobile agent preset');
        const presetSettings = settings.namespaces.find(namespace => namespace.ns === 'agent-preset-registry');
        const savedPreset = await call('settings.update', {
          ns: presetSettings.ns, expectedRevision: presetSettings.revision,
          patch: { selectedDefault: usablePreset.id },
        });
        assert.equal(savedPreset.value.selectedDefault, usablePreset.id);
        const appearance = settings.namespaces.find(namespace => namespace.ns === 'ui-theme');
        const savedAppearance = await call('settings.update', {
          ns: appearance.ns, expectedRevision: appearance.revision,
          patch: { fontSize: 18, codeFontSize: 14 },
        });
        assert.equal(savedAppearance.value.fontSize, 18);
        assert.equal(savedAppearance.value.codeFontSize, 14);
        const loop = settings.namespaces.find(namespace => namespace.ns === 'agent-loop');
        const maxParallelToolCalls = Math.max(1, loop.value.maxParallelToolCalls - 1);
        const updated = await call('settings.update', {
          ns: loop.ns, expectedRevision: loop.revision, patch: { maxParallelToolCalls },
        });
        assert.equal(updated.value.maxParallelToolCalls, maxParallelToolCalls);
        const persisted = (await call('settings.describe')).namespaces.find(namespace => namespace.ns === loop.ns);
        assert.equal(persisted.value.maxParallelToolCalls, maxParallelToolCalls);
        const ref = 'PURETALK_SMOKE_TEST_KEY';
        const before = await call('credentials.describe', { refs: [ref] });
        assert.equal(before.credentials[ref].configured, false);
        assert.equal(before.credentials[ref].writable, true);
        await call('credentials.set', { ref, value: dummyValue });
        const after = await call('credentials.describe', { refs: [ref] });
        assert.equal(after.credentials[ref].configured, true);
        assert.ok(!JSON.stringify(after).includes(dummyValue));
        const created = await call('session.create');
        const sessionId = created.sessionId ?? created.id ?? created.session?.id;
        assert.ok(sessionId, 'session.create returned no identifier');
        const project = await call('project.createLocal', { title: 'Synthetic study project' });
        assert.equal(project.workspace.title, 'Synthetic study project');
        const projectSession = await call('session.create', { workspaceId: project.workspace.workspaceId });
        const workspaceSnapshot = await call('workspace.list');
        assert.ok(workspaceSnapshot.items.find(row => row.workspaceId === project.workspace.workspaceId)
          .sessionIds.includes(projectSession.sessionId));
        await fs.writeFile(path.join(project.workspace.path, 'Project note.md'), 'Project scoped content');
        assert.ok((await call('artifact.list', { sessionId: projectSession.sessionId }))
          .files.some(file => file.path === 'Project note.md'));
        assert.ok(!(await call('artifact.list', { sessionId }))
          .files.some(file => file.path.endsWith('Project note.md')));
        const uploaded = await call('attachment.upload', { sessionId: projectSession.sessionId,
          name: 'test-notes.txt', data: Buffer.from('AttachmentBody-A145').toString('base64') });
        assert.ok(uploaded.receiptId);
        assert.equal(uploaded.file.name, 'test-notes.txt');
        const alternate = presets.presets.find(preset => preset.id === 'minimal' && !preset.broken);
        assert.ok(alternate, 'Missing minimal preset');
        await call('agentPreset.select', { agentId: sessionId, agentPreset: alternate.id });
        assert.equal((await call('session.projections', { sessionId })).values.agentPreset, alternate.id);
        await call('agentPreset.select', { agentId: sessionId, agentPreset: usablePreset.id });
        const withPreset = await call('session.create', { agentPreset: alternate.id });
        assert.equal((await call('session.projections', { sessionId: withPreset.sessionId })).values.agentPreset, alternate.id);
        await call('session.history', { sessionId });
        await call('skill.list', { sessionId });
        const providers = settings.namespaces.find(namespace => namespace.ns === 'llm-pi-ai');
        const provider = 'puretalk-smoke';
        const model = 'custom-smoke';
        await call('settings.update', {
          ns: providers.ns, expectedRevision: providers.revision,
          patch: { providers: { [provider]: {
            displayName: 'PureTalk smoke provider', api: 'openai-completions',
            retryPolicy: { mode: 'normal', maxRetries: 0 },
            baseURL: `http://127.0.0.1:${mock.address().port}/v1`, apiKeyEnv: ref,
            models: [{ id: model, input: ['text', 'image'] }],
          }, 'alternate-smoke': {
            displayName: 'Alternate synthetic provider', api: 'openai-completions',
            baseURL: `http://127.0.0.1:${mock.address().port}/v1`, apiKeyEnv: ref,
            models: [{ id: model }],
          } } },
        });
        const catalog = await call('session.models', { sessionId });
        const imageModel = catalog.groups.find(group => group.id === provider)?.models.find(entry => entry.id === model);
        assert.ok(imageModel, 'Missing configured model');
        const missingKey = await call('provider.test', { provider, address: 'https://changed.invalid/v1', model, key: '' });
        assert.deepEqual(missingKey, { status: 'key' });
        const configuredModels = (await call('settings.describe')).namespaces.find(namespace => namespace.ns === providers.ns)
          .value.providers[provider].models;
        assert.ok(configuredModels.find(entry => entry.id === model)?.input.includes('image'));
        const defaultModel = settings.namespaces.find(namespace => namespace.ns === 'agent-default-model');
        const savedDefaultModel = await call('settings.update', {
          ns: defaultModel.ns, expectedRevision: defaultModel.revision,
          patch: { provider, model },
        });
        const defaultCatalog = await call('session.models');
        assert.equal(defaultCatalog.current?.provider, provider);
        assert.equal(defaultCatalog.current?.model, model);
        await call('settings.update', {
          ns: defaultModel.ns, expectedRevision: savedDefaultModel.revision,
          patch: { provider: defaultModel.value.provider, model: defaultModel.value.model },
        });
        await call('session.selectModel', { sessionId, provider, model });
        const selectedCatalog = await call('session.models', { sessionId });
        assert.equal(selectedCatalog.current?.provider, provider);
        assert.equal(selectedCatalog.current?.model, model);
        const WebSocket = require(path.join(staging, 'node_modules/ws'));
        mux = new WebSocket(origin.replace(/^http:/, 'ws:') + '/api/events.mux', {
          headers: { Authorization: `Bearer ${status.token}` }, handshakeTimeout: 5000,
        });
        let delivered = false;
        let sawReasoning = false;
        let sawLiveText = false;
        let liveReadCall;
        let liveReadResult;
        let muxError;
        mux.on('error', error => { muxError = error; });
        mux.on('message', raw => {
          const payload = JSON.parse(String(raw)).payload;
          if (payload?.sessionId === sessionId && payload.event?.type === 'assistant/chunk' &&
              payload.event.transient && !delivered) {
            const chunk = payload.event.data.chunk;
            if (chunk.type === 'reasoning-delta' && chunk.text.includes('Synthetic public reasoning.')) sawReasoning = true;
            if (chunk.type === 'text-delta' && chunk.text.includes('Custom provider reached.')) sawLiveText = true;
          }
          if (payload?.sessionId === sessionId && payload.event?.type === 'assistant/message' &&
            JSON.stringify(payload.event).includes('Custom provider reached.')) delivered = true;
          if (payload?.sessionId !== sessionId) return;
          const event = payload.event;
          if (event?.type === 'tool/call' && event.data.callId === 'call_puretalk_read') liveReadCall = event;
          if (event?.type === 'tool/result' && event.data.message?.toolCallId === 'call_puretalk_read') liveReadResult = event;
        });
        let receivedReply = false;
        for (let attempt = 0; attempt < 40; attempt++) {
          const report = await fs.readFile(path.join(data, 'transport-status.txt'), 'utf8').catch(() => '');
          if (report === 'DSH mux connected') break;
          if (muxError) throw muxError;
          await pause(100);
        }
        await call('session.prompt', { sessionId, content: [{ type: 'text', text: 'Smoke test.' }] });
        for (let attempt = 0; attempt < 24; attempt++) {
          const history = await call('session.history', { sessionId });
          receivedReply ||= JSON.stringify(history).includes('Custom provider reached.');
          if (receivedReply && delivered) break;
          await pause(250);
        }
        assert.ok(receivedReply, 'DSH did not read a stream from the configured provider');
        assert.ok(delivered, 'The assistant reply did not arrive on the native conversation stream');
        assert.ok(sawLiveText, 'The client did not receive text before the completed reply');
        assert.ok(sawReasoning, 'The client did not receive provider reasoning before the completed reply');
        for (const question of [...lessonQueries, '你好，今天过得怎么样？']) {
          fixtureReply = lessonQueries.includes(question) ? lesson : undefined;
          const chat = await call('session.create');
          const args = { sessionId: chat.sessionId };
          await call('session.selectModel', { ...args, provider, model });
          await call('session.prompt', { ...args, content: [{ type: 'text', text: question }] });
          let reply;
          for (let i = 0; i < 50 && !reply; i++) {
            await pause(150);
            const events = (await call('session.history', args)).events;
            reply = events.find(row => row.event.type === 'assistant/message')?.event.data.message.content
              .find(block => block.type === 'text')?.text;
          }
          assert.ok(outbound.some(body => body.includes(question) && body.includes('讲解与随堂练习')),
            'Missing component instructions on the ordinary chat route');
          assert.equal(reply, lessonQueries.includes(question) ? lesson : 'Custom provider reached.');
        }
        fixtureReply = undefined;
        const failedChat = await call('session.create');
        const retrySession = { sessionId: failedChat.sessionId };
        await call('session.selectModel', { ...retrySession, provider, model });
        const retryImage = 'iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mNk+A8AAQUBAScY42YAAAAASUVORK5CYII=';
        const retryDraft = [{ type: 'image', name: 'offline.png', mediaType: 'image/png', data: retryImage },
          { type: 'text', text: retryText }];
        async function waitForRequest(inspectRequest, expected) {
          let state;
          for (let i = 0; i < 65; i++) {
            await pause(200);
            state = await call('session.history', { ...retrySession, inspectRequest });
            if (state.state === expected) return state;
          }
          throw new Error(`Expected ${expected}, got ${state.state} ${state.code ?? ''}`);
        }
        offline = true;
        await call('session.prompt', { ...retrySession, requestId: 'offline-first', content: retryDraft });
        const failed = await waitForRequest('offline-first', 'failed');
        assert.equal(failed.canResume, true, JSON.stringify(failed));
        offline = false;
        const retry = { ...retrySession, requestId: 'offline-retry', content: [], mode: 'queue' };
        await call('session.prompt', retry);
        await call('session.prompt', retry);
        await waitForRequest('offline-retry', 'done');
        const recovered = (await call('session.history', retrySession)).events.map(row => row.event);
        assert.equal(recovered.filter(e => e.type === 'user/message' && e.data.source?.kind === 'user').length, 1);
        assert.equal(recovered.filter(e => e.type === 'assistant/message').length, 1);
        const attempts = outbound.filter(body => body.includes(retryText) && body.includes('image_url'));
        assert.equal(attempts.length, 2);
        const images = [];
        for (const body of attempts) {
          const user = JSON.parse(body).filter(row => row.role === 'user' && JSON.stringify(row).includes(retryText));
          assert.equal(user.length, 1);
          const image = user[0].content.find(block => block.type === 'image_url');
          assert.ok(image?.image_url.url.startsWith('data:image/'));
          images.push(image.image_url.url);
        }
        assert.equal(images[0], images[1]); // DSH converts the original image to WebP at admission.
        console.log('Interrupted image + text recovered on the original turn, one user message.');
        const events = (await call('session.history', { sessionId })).events.map(record => record.event);
        assert.ok(events.some(event => event.type === 'user/message' && Number.isFinite(event.time)));
        assert.ok(events.some(event => event.type === 'assistant/message'));
        const projection = (await call('session.projections', { sessionId })).values;
        assert.ok(projection.sessionStats.steps > 0);
        assert.equal(projection.tokenUsage.outputTokens, 4);
        assert.equal(projection.tokenUsage.cacheReadTokens, 16);
        await call('session.selectModel', { sessionId, provider: 'alternate-smoke', model });
        const beforePreview = outbound.length;
        const preview = await call('session.preview', { sessionId });
        assert.equal(preview.required, true);
        assert.equal(preview.provider, 'alternate-smoke');
        assert.ok(preview.history.some(row => row.role === 'user' && row.text.includes('Smoke test.')));
        assert.ok(preview.history.some(row => row.role === 'assistant' && row.text.includes('Custom provider reached.')));
        assert.ok(!JSON.stringify(preview).includes(dummyValue));
        for (const previewRevision of [undefined, '', 'outdated']) {
          await assert.rejects(call('session.prompt', { sessionId, previewRevision, content: [
            { type: 'text', text: 'Unconfirmed request' }] }), /重新确认/);
        }
        assert.equal(outbound.length, beforePreview);
        assert.equal((await call('session.models', { sessionId })).current.provider, 'alternate-smoke');
        assert.ok(JSON.stringify(await call('session.history', { sessionId })).includes('Custom provider reached.'));
        await call('session.prompt', { sessionId, previewRevision: preview.revision,
          content: [{ type: 'text', text: 'Reply from the second route.' }] });
        const historicalModels = new Set();
        for (let attempt = 0; attempt < 32; attempt++) {
          const history = await call('session.history', { sessionId });
          for (const row of history.events) {
            if (row.event?.type !== 'assistant/message') continue;
            const source = row.event.data?.message?.source;
            if (source?.kind === 'model') historicalModels.add(`${source.provider}:${source.model}`);
          }
          if (historicalModels.has(`alternate-smoke:${model}`)) break;
          await pause(200);
        }
        assert.ok(historicalModels.has(`${provider}:${model}`), 'The first reply lost its recorded model route');
        assert.ok(historicalModels.has(`alternate-smoke:${model}`), 'The second reply lost its recorded model route');
        assert.equal((await call('session.preview', { sessionId })).required, false);
        await call('session.selectModel', { sessionId: projectSession.sessionId, provider, model });
        const transparentPng = 'iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mNk+A8AAQUBAScY42YAAAAASUVORK5CYII=';
        await call('session.prompt', { sessionId: projectSession.sessionId, content: [
          { type: 'text', text: projectPrompt },
          { type: 'text', text: fixedProjectReference },
          { type: 'file', receiptId: uploaded.receiptId },
          { type: 'image', mediaType: 'image/png', name: 'sample.png', data: transparentPng },
        ] });
        let projectHistory = [];
        for (let attempt = 0; attempt < 30; attempt++) {
          projectHistory = (await call('session.history', { sessionId: projectSession.sessionId })).events;
          if (projectHistory.some(row => row.event.type === 'assistant/message' &&
              row.event.data.message?.content.some(block => block.text === gradeReply))) break;
          await pause(200);
        }
        assert.ok(JSON.stringify(projectHistory).includes('test-notes.txt'));
        assert.ok(projectHistory.some(row => row.event.type === 'assistant/message' &&
          row.event.data.message?.content.some(block => block.text === gradeReply)), 'The grade reply did not survive replay');
        const projectRequest = outbound.find(request => request.includes(projectPrompt) && request.includes('image_url'));
        assert.ok(projectRequest?.includes(fixedProjectReference), 'Project reference was absent from the provider request');
        await call('session.selectModel', { sessionId: projectSession.sessionId, provider: 'alternate-smoke', model });
        const projectPreview = await call('session.preview', { sessionId: projectSession.sessionId });
        const projectPreviewText = JSON.stringify(projectPreview.history);
        assert.ok(projectPreview.required && projectPreviewText.includes(fixedProjectReference) &&
          projectPreviewText.includes('test-notes.txt') && projectPreviewText.includes('图片'));
        const priorCount = outbound.length;
        await assert.rejects(call('session.prompt', { sessionId: projectSession.sessionId, content: [
          { type: 'text', text: 'Canceled-C182' }] }), /重新确认/);
        assert.equal(outbound.length, priorCount);
        await call('session.prompt', { sessionId: projectSession.sessionId, previewRevision: projectPreview.revision,
          content: [{ type: 'text', text: 'Approved-Z812' }] });
        for (let i = 0; i < 40 && outbound.length === priorCount; i++) await pause(200);
        const confirmed = outbound.slice(priorCount).filter(row => row.includes('Approved-Z812'));
        assert.equal(confirmed.length, 1);
        for (const marker of ['History-H891', fixedProjectReference, 'test-notes.txt', gradeReply.slice(0, 20)]) {
          assert.ok(projectPreviewText.includes(marker) && confirmed[0].includes(marker), 'preview mismatch: ' + marker);
        }
        console.log('Synthetic transfer', ['image_url','AttachmentBody-A145','Canceled-C182'].map(token =>
          [token, confirmed[0].includes(token), projectPreviewText.includes(token)]));
        assert.ok(projectPreviewText.includes('不发送图片像素'));
        assert.ok(!confirmed[0].includes('image_url') && !confirmed[0].includes('AttachmentBody-A145') &&
          !confirmed[0].includes('Canceled-C182'));
        console.log('Synthetic text-only receiver: cancel=0 approved=1 history=1 project=1 fileRef=1 image=0 rawFileBody=0');
        const independentRequests = outbound.filter(request => request.includes('Smoke test.'));
        assert.ok(independentRequests.length > 0 && independentRequests.every(request =>
          !request.includes(fixedProjectReference) && !request.includes('test-notes.txt')));
        await call('session.prompt', { sessionId, content: [
          { type: 'text', text: readPrompt },
        ] });
        let readCall;
        let readResult;
        for (let attempt = 0; attempt < 30; attempt++) {
          const history = (await call('session.history', { sessionId })).events.map(row => row.event);
          readCall = history.find(event => event.type === 'tool/call' && event.data.callId === 'call_puretalk_read');
          readResult = history.find(event => event.type === 'tool/result' &&
            event.data.message?.toolCallId === 'call_puretalk_read');
          if (readCall && readResult && liveReadCall && liveReadResult &&
              history.some(event => event.seq > readResult.seq && event.type === 'turn/end')) break;
          await pause(200);
        }
        assert.equal(readCall?.data.name, 'read');
        assert.equal(JSON.parse(readCall.data.arguments).file_path, 'Example artifact.md');
        assert.ok(readResult, 'The tool result is missing from history');
        assert.ok(!readResult.data.message.isError, JSON.stringify(readResult.data));
        assert.ok(readResult.data.message.content.some(block => block.type === 'text' &&
          block.text.includes('# Local artifact')), JSON.stringify(readResult.data));
        assert.deepEqual(liveReadCall?.data, readCall.data);
        assert.deepEqual(liveReadResult?.data, readResult.data);
        await call('session.rename', { sessionId, title: 'Synthetic conversation' });
        assert.equal((await call('session.projections', { sessionId })).values.title, 'Synthetic conversation');
        const fork = await call('session.fork', { sessionId });
        assert.ok(fork.sessionId && fork.sessionId !== sessionId);
        await call('workspace.pinSession', { sessionId });
        assert.ok((await call('workspace.list')).pinnedSessionIds.includes(sessionId));
        await call('workspace.unpinSession', { sessionId });
        await call('workspace.archiveSession', { sessionId });
        assert.ok((await call('workspace.list')).archivedSessionIds.includes(sessionId));
        await call('workspace.unarchiveSession', { sessionId });
        assert.ok(!(await call('workspace.list')).archivedSessionIds.includes(sessionId));
        for (const endpoint of ['/api/events.mux', '/api/events.host']) {
          await new Promise((resolve, reject) => {
            const socket = new WebSocket(origin.replace(/^http:/, 'ws:') + endpoint, {
              headers: { Authorization: `Bearer ${status.token}` }, handshakeTimeout: 5000,
            });
            socket.once('error', reject);
            socket.once('open', () => { socket.close(); resolve(); });
          });
        }
        process.stdout.write('Local DSH passed project isolation, file/image prompts, provider switching, streams, tool calls and results, usage, and session management.\n');
        return;
      }
      if (server.exitCode !== null) throw new Error(`DSH exited (${server.exitCode}): ${errors}`);
      await pause(200);
    }
    throw new Error(`DSH did not publish startup status: ${errors}`);
  } finally {
    mux?.terminate();
    mock.close();
    if (server.exitCode === null) server.kill();
  }
}

check().catch(error => {
  process.stderr.write(`${error.message}\n`);
  process.exitCode = 1;
});
