'use strict';

// Answer-generation backends. Each provider exposes the same three operations
// (stream, complete, listModels) so main.js can stay provider-agnostic.

const PROVIDERS = {
  xai: {
    id: 'xai',
    label: 'xAI (Grok)',
    short: 'xAI',
    defaultModel: 'grok-4.20-0309-non-reasoning',
    keyHint: 'If blank, the xAI transcription key above is used. Get a key at console.x.ai.',
    keyPlaceholder: 'Paste xAI key for answers…',
    fallbackModels: [
      'grok-4.20-0309-non-reasoning',
      'grok-4.7',
      'grok-4.3',
      'grok-4.6',
      'grok-4.5',
      'grok-4.20-0309-reasoning',
      'grok-4.20-multi-agent-0309',
      'grok-build-0.1',
    ],
    style: 'openai',
    chatUrl: 'https://api.x.ai/v1/chat/completions',
    modelsUrl: 'https://api.x.ai/v1/models',
    warmUrl: 'https://api.x.ai/v1/models',
  },
  anthropic: {
    id: 'anthropic',
    label: 'Anthropic',
    short: 'Anthropic',
    defaultModel: 'claude-sonnet-5-5',
    keyHint: 'Get a key at console.anthropic.com.',
    keyPlaceholder: 'Paste Anthropic key (sk-ant-…)…',
    // Newest first, fastest to most capable.
    fallbackModels: [
      'claude-haiku-5-5',
      'claude-sonnet-5-5',
      'claude-opus-5-5',
      'claude-fable-5-2',
      'claude-fable-5-1',
      'claude-sonnet-5',
      'claude-opus-5',
    ],
    style: 'anthropic',
    chatUrl: 'https://api.anthropic.com/v1/messages',
    modelsUrl: 'https://api.anthropic.com/v1/models',
    warmUrl: 'https://api.anthropic.com/v1/models',
  },
  openai: {
    id: 'openai',
    label: 'OpenAI',
    short: 'OpenAI',
    defaultModel: 'gpt-6.1-terra',
    keyHint: 'Get a key at platform.openai.com/api-keys.',
    keyPlaceholder: 'Paste OpenAI key (sk-…)…',
    // GPT-6 series: Luna (fast), Terra (mid), Sol (high-end), Astra (flagship).
    fallbackModels: [
      'gpt-6-luna',
      'gpt-6.1-terra',
      'gpt-6.1-sol',
      'gpt-6-astra',
      'gpt-6-sol',
      'gpt-6.1-terra-pro',
      'gpt-6.1-sol-pro',
      'gpt-6-astra-pro',
      'gpt-5.6-luna',
      'gpt-5.6-terra',
      'gpt-5.6-sol',
    ],
    style: 'openai',
    chatUrl: 'https://api.openai.com/v1/chat/completions',
    modelsUrl: 'https://api.openai.com/v1/models',
    warmUrl: 'https://api.openai.com/v1/models',
  },
  // One key for many vendors' models. OpenAI-compatible chat endpoint; model
  // ids are "vendor/model". The model list is public (no key needed).
  openrouter: {
    id: 'openrouter',
    label: 'OpenRouter',
    short: 'OpenRouter',
    defaultModel: 'anthropic/claude-sonnet-5.5',
    keyHint: 'Get a key at openrouter.ai/keys.',
    keyPlaceholder: 'Paste OpenRouter key (sk-or-…)…',
    fallbackModels: [
      'anthropic/claude-haiku-5.5',
      'anthropic/claude-sonnet-5.5',
      'anthropic/claude-opus-5.5',
      'anthropic/claude-fable-5.2',
      'openai/gpt-6-luna',
      'openai/gpt-6.1-terra',
      'openai/gpt-6.1-sol',
      'openai/gpt-6-astra',
      'google/gemini-3.8-flash',
      'x-ai/grok-4.7',
      'deepseek/deepseek-v4.1-flash',
    ],
    style: 'openai',
    chatUrl: 'https://openrouter.ai/api/v1/chat/completions',
    modelsUrl: 'https://openrouter.ai/api/v1/models',
    warmUrl: 'https://openrouter.ai/api/v1/models',
  },
};

const PROVIDER_ORDER = ['xai', 'anthropic', 'openai', 'openrouter'];

// Node's default undici keep-alive is ~4s, so a pause between interview
// questions drops the socket and the next answer pays TLS again. Hold the
// pool open for the length of a session.
(function installKeepAlive() {
  for (const id of ['undici', 'node:undici']) {
    try {
      const u = require(id);
      if (!u.Agent || !u.setGlobalDispatcher) continue;
      // HTTP/1.1, several sockets. HTTP/2 with pipelining:1 serializes every
      // POST on one connection, so a cache-warm can stall the live stream ~10s
      // and buffer SSE until the response is complete.
      const opts = {
        keepAliveTimeout: 60_000,
        keepAliveMaxTimeout: 600_000,
        connections: 8,
        pipelining: 1,
      };
      u.setGlobalDispatcher(new u.Agent(opts));
      return;
    } catch {}
  }
})();

function getProvider(id) {
  return PROVIDERS[id] || PROVIDERS.xai;
}

function providerList() {
  return PROVIDER_ORDER.map((id) => {
    const p = PROVIDERS[id];
    return {
      id: p.id,
      label: p.label,
      short: p.short,
      defaultModel: p.defaultModel,
      keyHint: p.keyHint,
      keyPlaceholder: p.keyPlaceholder,
      fallbackModels: p.fallbackModels.slice(),
    };
  });
}

function authHeaders(provider, apiKey, extra) {
  extra = extra || {};
  if (provider.style === 'anthropic') {
    const h = {
      'x-api-key': apiKey,
      'anthropic-version': '2023-06-01',
      'anthropic-beta': 'prompt-caching-2024-07-31',
      'Content-Type': 'application/json',
    };
    if (extra.stream) {
      h.Accept = 'text/event-stream';
      h['Cache-Control'] = 'no-cache';
    }
    return h;
  }
  const h = { Authorization: `Bearer ${apiKey}`, 'Content-Type': 'application/json' };
  if (extra.stream) {
    h.Accept = 'text/event-stream';
    h['Cache-Control'] = 'no-cache';
  }
  // Sticky routing so xAI prompt-cache hits the same server across turns.
  if (provider.id === 'xai' && extra.convId) h['x-grok-conv-id'] = String(extra.convId);
  // OpenRouter asks apps to say who they are (shown on its usage page).
  if (provider.id === 'openrouter') { h['HTTP-Referer'] = 'https://github.com/rodanielflorea/PowerBack'; h['X-Title'] = 'Ace'; }
  return h;
}

function parseDataUrl(url) {
  const m = String(url || '').match(/^data:([^;]+);base64,(.+)$/);
  if (!m) return null;
  return { mime: m[1], data: m[2] };
}

function splitSystemMessages(messages) {
  const system = [];
  const rest = [];
  for (const m of messages || []) {
    if (m.role === 'system') {
      if (typeof m.content === 'string') system.push(m.content);
      else if (Array.isArray(m.content)) {
        system.push(m.content.map((p) => p.text || '').filter(Boolean).join('\n'));
      }
    } else {
      rest.push(m);
    }
  }
  return { system: system.filter(Boolean).join('\n\n'), messages: rest };
}

function toAnthropicContent(content) {
  if (typeof content === 'string') return content;
  if (!Array.isArray(content)) return String(content || '');
  const parts = [];
  for (const part of content) {
    if (!part) continue;
    if (part.type === 'text' && part.text) parts.push({ type: 'text', text: part.text });
    else if (part.type === 'image_url') {
      const parsed = parseDataUrl(part.image_url && part.image_url.url);
      if (parsed) {
        parts.push({
          type: 'image',
          source: { type: 'base64', media_type: parsed.mime || 'image/png', data: parsed.data },
        });
      }
    }
  }
  return parts.length ? parts : '';
}

// How much a Claude model thinks before its first words. The 5.x models think
// by default, which delays an interview answer, so the fast ones are told not
// to and the big ones to think little; code gets a bit more. Any of these a
// model refuses, the request is sent again without (streamAttempts).
function anthropicSpeedFields(model, purpose) {
  const m = String(model || '');
  const code = purpose === 'code';
  if (/claude-haiku-5-5/.test(m)) return { thinking: { type: 'disabled' } };
  if (/claude-sonnet-5-5/.test(m)) return { thinking: { type: 'between_tools' } };
  if (/claude-(opus-5|fable-5|mythos-5)/.test(m)) return { output_config: { effort: code ? 'medium' : 'low' } };
  return null;
}

function toAnthropicBody(model, messages, { stream, maxTokens }) {
  const split = splitSystemMessages(messages);
  const body = {
    model,
    max_tokens: maxTokens || 16384,
    stream: !!stream,
    messages: split.messages.map((m) => ({
      role: m.role === 'assistant' ? 'assistant' : 'user',
      content: toAnthropicContent(m.content),
    })),
  };
  if (split.system) {
    // Mark the (large, stable) system prefix as cacheable so later questions
    // skip re-prefilling the CV / JD / prompt.
    body.system = [{
      type: 'text',
      text: split.system,
      cache_control: { type: 'ephemeral' },
    }];
  }
  return body;
}

function toOpenAiInputContent(content) {
  if (typeof content === 'string') return content;
  if (!Array.isArray(content)) return String(content || '');
  const parts = [];
  for (const part of content) {
    if (!part) continue;
    if (part.type === 'text' && part.text) parts.push({ type: 'input_text', text: part.text });
    else if (part.type === 'image_url') {
      const url = part.image_url && part.image_url.url;
      if (url) parts.push({ type: 'input_image', image_url: url });
    }
  }
  return parts.length ? parts : '';
}

function toOpenAiResponsesBody(model, messages, { stream, maxTokens }) {
  const split = splitSystemMessages(messages);
  const body = {
    model,
    stream: !!stream,
    input: split.messages.map((m) => ({
      role: m.role === 'assistant' ? 'assistant' : 'user',
      content: m.role === 'assistant' && typeof m.content === 'string'
        ? m.content
        : toOpenAiInputContent(m.content),
    })),
  };
  if (split.system) body.instructions = split.system;
  if (maxTokens) body.max_output_tokens = maxTokens;
  return body;
}

async function readSseLines(res, onLine) {
  const reader = res.body.getReader();
  const decoder = new TextDecoder();
  let buffer = '';
  while (true) {
    const { done, value } = await reader.read();
    if (done) break;
    buffer += decoder.decode(value, { stream: true });
    const lines = buffer.split(/\r?\n/);
    buffer = lines.pop();
    for (const line of lines) onLine(line);
  }
  if (buffer) onLine(buffer);
}

function parseSseData(line) {
  const t = String(line || '').trim();
  if (!t.startsWith('data:')) return null;
  const payload = t.slice(5).trim();
  if (!payload || payload === '[DONE]') return null;
  try { return JSON.parse(payload); } catch { return null; }
}

function deltaFromOpenAi(json) {
  const choice = json && json.choices && json.choices[0];
  if (!choice) return '';
  const delta = choice.delta || {};
  if (typeof delta.content === 'string') return delta.content;
  if (Array.isArray(delta.content)) {
    return delta.content.map((p) => (p && (p.text || p.content)) || '').join('');
  }
  return '';
}

function deltaFromAnthropic(json) {
  if (!json || json.type !== 'content_block_delta') return '';
  const d = json.delta || {};
  if (d.type === 'text_delta') return d.text || '';
  return '';
}

function deltaFromOpenAiResponses(json) {
  if (!json) return '';
  if (json.type === 'response.output_text.delta') {
    return typeof json.delta === 'string' ? json.delta : '';
  }
  if (json.type === 'response.content_part.delta' && json.delta) {
    if (typeof json.delta === 'string') return json.delta;
    if (typeof json.delta.text === 'string') return json.delta.text;
  }
  return deltaFromOpenAi(json);
}

function textFromOpenAi(data) {
  if (data && typeof data.output_text === 'string' && data.output_text.trim()) return data.output_text.trim();
  const items = (data && data.output) || [];
  let out = '';
  for (const item of items) {
    const parts = (item && item.content) || [];
    for (const p of parts) {
      if (p && (p.type === 'output_text' || p.type === 'text') && p.text) out += p.text;
    }
  }
  if (out.trim()) return out.trim();
  return ((data && data.choices && data.choices[0] && data.choices[0].message && data.choices[0].message.content) || '').trim();
}

function textFromAnthropic(data) {
  const blocks = (data && data.content) || [];
  return blocks.filter((b) => b && b.type === 'text').map((b) => b.text || '').join('').trim();
}

// GPT-5 and later (GPT-6, GPT-6.1, …): reasoning models with these parameters.
function isGpt5(model) {
  return /^gpt-([5-9]|\d{2})/i.test(String(model || ''));
}

function isXaiReasoningModel(model) {
  const s = String(model || '');
  return /grok-4\.6|grok-4\.5|grok-4\.20-multi-agent|grok-4\.20-0309-reasoning/.test(s);
}

function openaiChatBody(model, messages, { stream, maxTokens, purpose, effort }) {
  const body = { model, messages, stream: !!stream };
  if (maxTokens) {
    if (isGpt5(model)) body.max_completion_tokens = maxTokens;
    else body.max_tokens = maxTokens;
  }
  // GPT-5.x defaults to medium reasoning and holds visible tokens until
  // thinking finishes. Interview answers need first-token speed; code gets a
  // little thought.
  if (isGpt5(model)) body.reasoning_effort = effort || gptEffort(model, purpose);
  return body;
}

// The least reasoning a GPT model accepts for this kind of answer. GPT-6.1 Sol,
// GPT-6 Astra and the Pro models refuse 'none' (400: "does not support
// 'none'"); for others not yet known, streamAttempts retries with 'low'.
function gptEffort(model, purpose) {
  if (purpose === 'code') return 'low';
  return /gpt-6\.1-sol|gpt-6-astra|-pro\b/i.test(String(model || '')) ? 'low' : 'none';
}

function xaiChatBody(model, messages, { stream, maxTokens }) {
  const body = { model, messages, stream: !!stream };
  if (maxTokens) body.max_tokens = maxTokens;
  // Prefer no thinking. Models that reject `none` still get `low`.
  if (isXaiReasoningModel(model)) body.reasoning_effort = 'low';
  else if (/grok-4\.3/i.test(String(model || ''))) body.reasoning_effort = 'none';
  return body;
}

// OpenRouter: the plain OpenAI chat shape. Reasoning models are asked for
// the least thinking, kept out of the stream, for a fast first token
// (`enabled: false` is rejected by Claude: "reasoning is mandatory"); a model
// that rejects the `reasoning` field gets the body without it (second attempt).
// Thinking counts against max_tokens on OpenRouter. With the long interview
// prompt, Claude Haiku 5.5 at "low" thought until the 700-token answer cap ran
// out (finish_reason "length"): an empty or cut-off answer, seen 2026-12-17.
// So thinking gets its own room on top of the answer's cap, and Haiku (which
// OpenRouter lets run without thinking) is asked for none.
const OPENROUTER_THINKING_ROOM = 2048;
function openrouterChatBody(model, messages, { stream, maxTokens, lowReasoning, purpose, effort }) {
  const body = { model, messages, stream: !!stream };
  if (maxTokens) body.max_tokens = maxTokens + OPENROUTER_THINKING_ROOM;
  if (lowReasoning) body.reasoning = { effort: effort || (purpose === 'code' ? 'medium' : 'low'), exclude: true };
  return body;
}
// Models OpenRouter runs with no thinking at all (Sonnet and bigger refuse:
// "Reasoning is mandatory for this endpoint").
function openrouterNoThinking(model, purpose) {
  return purpose !== 'code' && /claude-haiku/i.test(String(model || ''));
}

function streamAttempts(p, model, messages, { maxTokens, convId, purpose } = {}) {
  const cap = maxTokens || (p.style === 'anthropic' ? 16384 : undefined);
  if (p.style === 'anthropic') {
    const plain = toAnthropicBody(model, messages, { stream: true, maxTokens: cap || 16384 });
    const speed = anthropicSpeedFields(model, purpose);
    const attempts = [];
    if (speed) attempts.push({ url: p.chatUrl, body: { ...plain, ...speed }, takeDelta: deltaFromAnthropic, onlyIf400: true });
    attempts.push({ url: p.chatUrl, body: plain, takeDelta: deltaFromAnthropic });
    return attempts;
  }
  if (p.id === 'openai') {
    const effort = isGpt5(model) ? gptEffort(model, purpose) : null;
    const chatBody = openaiChatBody(model, messages, { stream: true, maxTokens: cap, purpose });
    const respBody = { ...toOpenAiResponsesBody(model, messages, { stream: true, maxTokens: cap }), reasoning: { effort: effort === 'none' ? 'low' : (effort || 'low') } };
    if (convId) respBody.prompt_cache_key = String(convId);
    const takeChat = (json) => deltaFromOpenAi(json) || deltaFromOpenAiResponses(json);
    return [
      { url: 'https://api.openai.com/v1/chat/completions', body: chatBody, takeDelta: takeChat },
      // A model that refuses no reasoning at all: the same with a little.
      ...(effort === 'none' ? [{ url: 'https://api.openai.com/v1/chat/completions', body: openaiChatBody(model, messages, { stream: true, maxTokens: cap, purpose, effort: 'low' }), takeDelta: takeChat }] : []),
      {
        url: 'https://api.openai.com/v1/responses',
        body: respBody,
        takeDelta: (json) => deltaFromOpenAiResponses(json) || deltaFromOpenAi(json),
      },
    ];
  }
  if (p.id === 'openrouter') {
    return [
      ...(openrouterNoThinking(model, purpose)
        ? [{ url: p.chatUrl, body: openrouterChatBody(model, messages, { stream: true, maxTokens: cap, lowReasoning: true, purpose, effort: 'none' }), takeDelta: deltaFromOpenAi, onlyIf400: true }]
        : []),
      { url: p.chatUrl, body: openrouterChatBody(model, messages, { stream: true, maxTokens: cap, lowReasoning: true, purpose }), takeDelta: deltaFromOpenAi },
      { url: p.chatUrl, body: openrouterChatBody(model, messages, { stream: true, maxTokens: cap }), takeDelta: deltaFromOpenAi },
    ];
  }
  return [{
    url: p.chatUrl,
    body: xaiChatBody(model, messages, { stream: true, maxTokens: cap }),
    takeDelta: deltaFromOpenAi,
  }];
}

async function throwIfNotOk(res) {
  if (res.ok) return;
  let text = '';
  try { text = await res.text(); } catch {}
  const err = new Error(text.slice(0, 400) || `HTTP ${res.status}`);
  err.status = res.status;
  err.body = text;
  throw err;
}

async function streamChat({ provider, apiKey, model, messages, signal, onDelta, convId, maxTokens, purpose }) {
  const p = typeof provider === 'string' ? getProvider(provider) : provider;
  const attempts = streamAttempts(p, model, messages, { maxTokens, convId, purpose });
  let lastErr = null;
  const headers = authHeaders(p, apiKey, { stream: true, convId });

  for (let i = 0; i < attempts.length; i++) {
    const { url, body, takeDelta } = attempts[i];
    try {
      const res = await fetch(url, {
        method: 'POST',
        headers,
        body: JSON.stringify(body),
        signal,
      });
      await throwIfNotOk(res);
      await readSseLines(res, (line) => {
        const json = parseSseData(line);
        if (!json) return;
        const delta = takeDelta(json);
        if (delta && onDelta) onDelta(delta);
      });
      return;
    } catch (e) {
      if (e && e.name === 'AbortError') throw e;
      lastErr = e;
      if (i === attempts.length - 1) throw e;
      if (attempts[i].onlyIf400 && e.status !== 400) throw e;
    }
  }
  if (lastErr) throw lastErr;
}

async function completeChat({ provider, apiKey, model, messages, maxTokens, signal, convId }) {
  const p = typeof provider === 'string' ? getProvider(provider) : provider;
  let url;
  let body;
  if (p.style === 'anthropic') {
    url = p.chatUrl;
    body = toAnthropicBody(model, messages, { stream: false, maxTokens: maxTokens || 16 });
  } else if (p.id === 'openai') {
    url = 'https://api.openai.com/v1/chat/completions';
    body = openaiChatBody(model, messages, { stream: false, maxTokens: maxTokens || 16 });
  } else if (p.id === 'openrouter') {
    url = p.chatUrl;
    body = openrouterChatBody(model, messages, { stream: false, maxTokens: maxTokens || 16 });
  } else {
    url = p.chatUrl;
    body = xaiChatBody(model, messages, { stream: false, maxTokens: maxTokens || 16 });
  }

  const res = await fetch(url, {
    method: 'POST',
    headers: authHeaders(p, apiKey, { convId }),
    body: JSON.stringify(body),
    signal,
  });
  if (!res.ok) return '';
  const data = await res.json();
  if (p.style === 'anthropic') return textFromAnthropic(data);
  return textFromOpenAi(data);
}

function isChatModelId(provider, id) {
  const s = String(id || '').toLowerCase();
  if (!s) return false;
  if (provider.id === 'xai') {
    if (!s.startsWith('grok-')) return false;
    return !/imagine|voice|tts|stt|image|video/.test(s);
  }
  if (provider.id === 'openai') {
    // GPT-4 generation models are being retired; only 5.x is offered.
    if (!/^gpt-([5-9]|\d{2})/.test(s)) return false;
    return !/realtime|transcribe|tts|audio|image|search|moderation|instruct|codex|chat-latest/.test(s);
  }
  // Dated snapshots (claude-…-20251001) are the older generations.
  if (provider.id === 'anthropic') return s.startsWith('claude-') && !/-\d{8}$/.test(s);
  if (provider.id === 'openrouter') return !/:batch$|:free$|:online$|-image\b|\bimage-|-tts\b|-audio\b|embedding/.test(s);
  return true;
}

// OpenRouter lists hundreds of models; keep the text chat ones, the curated
// list first, then the rest newest first.
function openrouterModelIds(data, fallback) {
  const rows = (data || []).filter((m) => m && m.id && isChatModelId(PROVIDERS.openrouter, m.id)).filter((m) => {
    const out = (m.architecture && m.architecture.output_modalities) || [];
    const inp = (m.architecture && m.architecture.input_modalities) || [];
    return (!out.length || out.includes('text')) && (!inp.length || inp.includes('text'));
  });
  rows.sort((a, b) => (b.created || 0) - (a.created || 0));
  const ids = rows.map((m) => m.id);
  const curated = fallback.filter((id) => ids.includes(id));
  return curated.concat(ids.filter((id) => !curated.includes(id))).slice(0, 250);
}

async function listModels({ provider, apiKey }) {
  const p = typeof provider === 'string' ? getProvider(provider) : provider;
  if (!apiKey && p.id !== 'openrouter') return null;
  try {
    let ids = [];
    if (p.id === 'openrouter') {
      const r = await fetch(p.modelsUrl, { headers: apiKey ? authHeaders(p, apiKey) : {} });
      if (!r.ok) return null;
      const data = await r.json();
      ids = openrouterModelIds(data.data, p.fallbackModels);
      return ids.length ? ids : null;
    }
    if (p.style === 'anthropic') {
      const r = await fetch(p.modelsUrl, { headers: authHeaders(p, apiKey) });
      if (!r.ok) return null;
      const data = await r.json();
      ids = (data.data || data.models || [])
        .map((m) => (typeof m === 'string' ? m : m.id))
        .filter(Boolean);
    } else {
      const r = await fetch(p.modelsUrl, { headers: authHeaders(p, apiKey) });
      if (!r.ok) return null;
      const data = await r.json();
      ids = (data.data || data.models || [])
        .map((m) => (typeof m === 'string' ? m : m.id))
        .filter(Boolean);
    }
    ids = ids.filter((id) => isChatModelId(p, id));
    return ids.length ? ids : null;
  } catch {
    return null;
  }
}

function extractApiErrorMessage(body) {
  const text = String(body || '');
  if (!text) return '';
  try {
    const data = JSON.parse(text);
    const err = data.error || data;
    if (err && typeof err.message === 'string' && err.message.trim()) return err.message.trim();
  } catch {}
  return '';
}

function friendlyAnswerError(provider, status, body) {
  const name = (provider && provider.label) || 'API';
  const detail = extractApiErrorMessage(body);
  if (detail && (status === 400 || status === 403 || status === 404)) {
    return `${name}: ${detail}`;
  }
  switch (status) {
    case 400: return `${name} rejected the answer request (400). Check the model in Settings → API keys.`;
    case 401:
    case 403: return `${name} rejected your answer key (${status}). Set/verify the key in Settings → API keys → Answer generation.`;
    case 402: return `${name} has no credits left (402).`;
    case 429: return `${name} rate limit / out of credits (429). Try again shortly.`;
    default:  return `${name} answer request failed (${status || 'unknown'}).`;
  }
}

function modelAbbr(providerId, modelId) {
  const id = String(modelId || '');
  const p = providerId || 'xai';
  if (p === 'xai') {
    return id.replace('grok-', 'G').replace(/\.\d+$/, '').replace(/-.*/, '').slice(0, 4) || 'xAI';
  }
  if (p === 'anthropic') {
    if (/fable/i.test(id)) return 'CF';
    if (/opus/i.test(id)) return 'CO';
    if (/sonnet/i.test(id)) return 'CS';
    if (/haiku/i.test(id)) return 'CH';
    return 'Cl';
  }
  if (p === 'openai') {
    if (/astra/i.test(id)) return 'Ast';
    if (/luna/i.test(id)) return 'Lun';
    if (/terra/i.test(id)) return 'Ter';
    if (/sol/i.test(id)) return 'Sol';
    return 'GPT';
  }
  if (p === 'openrouter') {
    const name = id.slice(id.indexOf('/') + 1);
    if (/claude/i.test(name)) return modelAbbr('anthropic', name);
    if (/gpt/i.test(name)) return modelAbbr('openai', name);
    if (/grok/i.test(name)) return modelAbbr('xai', name);
    if (/gemini/i.test(name)) return 'Gem';
    if (/deepseek/i.test(name)) return 'DS';
    if (/qwen/i.test(name)) return 'Qw';
    if (/mistral/i.test(name)) return 'Mi';
    if (/llama/i.test(name)) return 'Ll';
    return 'OR';
  }
  return 'M';
}

module.exports = {
  PROVIDERS,
  PROVIDER_ORDER,
  getProvider,
  providerList,
  streamChat,
  completeChat,
  listModels,
  friendlyAnswerError,
  modelAbbr,
};
