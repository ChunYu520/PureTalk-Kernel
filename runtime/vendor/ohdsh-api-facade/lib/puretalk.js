import { createHash } from 'node:crypto';
import { credentialRef } from '@deepseek-ai/dsh-credentials';

// Only an unchanged saved endpoint may use a stored credential. Never return the response body.
export async function testProvider(args, savedProfile, resolveSecret, send = fetch) {
    const official = args.official === true;
    const address = official ? 'https://api.deepseek.com/anthropic' : args.address;
    const model = args.model;
    if (typeof address !== 'string' || !/^https:\/\/[a-z0-9.-]+(?::\d{1,5})?(?:\/[^\s?#]*)?$/i.test(address) ||
        /[@\\]/.test(address) || typeof model !== 'string' || !model.trim()) return 'invalid';
    let key = args.key;
    if (!key && savedProfile?.baseURL === address && savedProfile.apiKeyEnv) {
        key = (await resolveSecret(credentialRef(savedProfile.apiKeyEnv)))?.value;
    }
    if (!key || !/^[!-~]+$/.test(key)) return 'key';
    try {
        const response = await send(address.replace(/\/+$/, '') + (official ? '/v1/messages' : '/chat/completions'), {
            method: 'POST', redirect: 'error', signal: AbortSignal.timeout(10000),
            headers: official ? { 'x-api-key': key, 'anthropic-version': '2023-06-01', 'Content-Type': 'application/json' }
                : { Authorization: 'Bearer ' + key, 'Content-Type': 'application/json' },
            body: JSON.stringify({ model, messages: [{ role: 'user', content: 'Hi' }], max_tokens: 1, stream: false }),
        });
        if (response.status === 401 || response.status === 403) return 'auth';
        if (response.status === 429) return 'quota';
        if (response.status >= 500) return 'service';
        const data = await response.json().catch(() => null);
        if (data?.error || !response.ok) {
            const detail = String(data?.error?.code ?? '') + ' ' + String(data?.error?.message ?? '');
            if (/invalid.api.key|unauthori[sz]ed|authentication/i.test(detail)) return 'auth';
            if (/model|模型/i.test(detail)) return 'model';
            return response.status === 404 ? 'address' : 'invalid';
        }
        return (official ? data?.role : data?.choices?.[0]?.message?.role) === 'assistant' ? 'ok' : 'invalid';
    } catch {
        return 'network';
    }
}

function describeBlock(block, textOnly) {
    switch (block.type) {
        case 'text': return block.text;
        case 'reasoning': return '推理记录 · ' + block.text;
        case 'tool-call': return block.name + ' ' + block.arguments;
        case 'image':
        case 'file': {
            const ref = block.attachment;
            const kind = block.type === 'file' ? '文件引用' : block.offloaded ? '图片引用' :
                textOnly ? '图片（目标模型仅接收文本，不发送图片像素）' : '图片';
            return [kind, ref.name ?? ref.fileName ?? ref.attachmentId, ref.mediaType,
                ref.byteSize ? ref.byteSize + ' B' : ''].filter(Boolean).join(' · ');
        }
        default: return block.toolName ?? block.type;
    }
}

// Use the same post-compaction message surface that feeds the agent, not UI bubbles.
export async function previewContext(ctx, gateway, peer, sessionId, includeHistory) {
    const { values } = await gateway.invoke({ namespace: 'session', method: 'projections',
        args: { request: { sessionId } }, peer, signal: AbortSignal.timeout(10000) });
    const selection = values.modelSelection;
    const current = selection?.next ?? ctx.get('agents', true)?.get(sessionId)?.model.current();
    const previous = selection?.lastUsed?.provider;
    const required = !!previous && previous !== current?.provider;
    if (!required && !includeHistory) return { required: false };
    const session = ctx.get('sessions', true)?.get(sessionId);
    if (!session || !current) throw new Error('无法读取会话上下文');
    const messages = session.deriveMessages().filter(message => message.role !== 'system');
    let textOnly = false;
    if (messages.some(message => message.content.some(block => block.type === 'image'))) {
        const settings = await gateway.invoke({ namespace: 'settings', method: 'describe',
            args: {}, peer, signal: AbortSignal.timeout(5000) });
        const profile = settings.namespaces.find(row => row.ns === 'llm-pi-ai')?.value.providers?.[current.provider];
        const target = profile?.models?.find(model => model.id === current.model);
        textOnly = !!target && !(target.input ?? ['text']).includes('image');
    }
    const history = messages
        .map(message => ({ role: message.role, text: message.content.map(block => describeBlock(block, textOnly)).join('\n') }))
        .filter(row => row.text);
    const revision = createHash('sha256').update(JSON.stringify([sessionId, current, history])).digest('hex');
    return { required, provider: current.provider, model: current.model, history, revision };
}
