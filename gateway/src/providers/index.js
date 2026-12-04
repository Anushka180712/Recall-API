'use strict';
/*
 * Provider access through the official SDKs (@anthropic-ai/sdk, openai).
 * Clients are created per API key, so a request that brings its own key
 * ("bring your own key") never uses the server's key, and vice versa.
 */
const Anthropic = require('@anthropic-ai/sdk');
const OpenAIMod = require('openai');
const { MockProvider } = require('./mock');

const OpenAI = OpenAIMod.OpenAI || OpenAIMod.default || OpenAIMod;
const AnthropicClient = Anthropic.Anthropic || Anthropic.default || Anthropic;

class Providers {
  constructor(cfg) {
    this.cfg = cfg; // getter
    this.clients = new Map();
    this.mock = new MockProvider();
  }

  isMock() { return !!this.cfg().mock; }

  hasServerKey(provider) {
    if (this.isMock()) return true;
    const p = this.cfg().providers[provider];
    return !!(p && p.apiKey);
  }

  client(provider, apiKey) {
    const conf = this.cfg().providers[provider] || {};
    const key = apiKey || conf.apiKey;
    if (!key) {
      const err = new Error(`No ${provider === 'anthropic' ? 'ANTHROPIC_API_KEY' : 'OPENAI_API_KEY'} configured on the gateway, and the request did not include its own key.`);
      err.status = 401;
      throw err;
    }
    const cacheKey = provider + '\u0000' + key + '\u0000' + (conf.baseURL || '');
    let c = this.clients.get(cacheKey);
    if (!c) {
      const opts = { apiKey: key, maxRetries: 2 };
      if (conf.baseURL) opts.baseURL = conf.baseURL;
      c = provider === 'anthropic' ? new AnthropicClient(opts) : new OpenAI(opts);
      this.clients.set(cacheKey, c);
    }
    return c;
  }

  /**
   * One chat call. Non-streaming returns the response object; streaming
   * returns an async iterable of provider events (Anthropic) or chunks (OpenAI).
   */
  async chat(provider, body, { apiKey, stream = false, headers = {}, signal } = {}) {
    if (this.isMock()) return this.mock.chat(provider, body, { stream });
    const c = this.client(provider, apiKey);
    const opts = { headers, signal };
    if (provider === 'anthropic') {
      return c.messages.create(stream ? { ...body, stream: true } : { ...body, stream: undefined }, opts);
    }
    const req = stream ? { ...body, stream: true, stream_options: { ...(body.stream_options || {}), include_usage: true } } : { ...body, stream: undefined, stream_options: undefined };
    return c.chat.completions.create(req, opts);
  }

  async listModels(provider, apiKey) {
    if (this.isMock()) return [];
    const c = this.client(provider, apiKey);
    const out = [];
    for await (const m of c.models.list()) out.push(m.id);
    return out;
  }

  embeddingClient() {
    if (this.isMock()) return null;
    const conf = this.cfg().providers.openai;
    return conf && conf.apiKey ? this.client('openai') : null;
  }

  // ---- batches ----------------------------------------------------------------

  /** Submit a batch. items: [{custom_id, body}]. Returns provider batch id (+ input file). */
  async submitBatch(provider, items) {
    if (this.isMock()) return this.mock.submitBatch(provider, items);
    const c = this.client(provider);
    if (provider === 'anthropic') {
      const b = await c.messages.batches.create({ requests: items.map((it) => ({ custom_id: it.custom_id, params: it.body })) });
      return { id: b.id };
    }
    const jsonl = items.map((it) => JSON.stringify({ custom_id: it.custom_id, method: 'POST', url: '/v1/chat/completions', body: it.body })).join('\n');
    const file = await c.files.create({ file: await OpenAIMod.toFile(Buffer.from(jsonl), 'recall-batch.jsonl'), purpose: 'batch' });
    const b = await c.batches.create({ input_file_id: file.id, endpoint: '/v1/chat/completions', completion_window: '24h' });
    return { id: b.id, inputFileId: file.id };
  }

  /** Returns {done, status, results?: [{custom_id, ok, response?, error?}]} */
  async pollBatch(provider, batchId) {
    if (this.isMock()) return this.mock.pollBatch(provider, batchId);
    const c = this.client(provider);
    if (provider === 'anthropic') {
      const b = await c.messages.batches.retrieve(batchId);
      if (b.processing_status !== 'ended') return { done: false, status: b.processing_status };
      const results = [];
      for await (const r of await c.messages.batches.results(batchId)) {
        if (r.result.type === 'succeeded') results.push({ custom_id: r.custom_id, ok: true, response: r.result.message });
        else results.push({ custom_id: r.custom_id, ok: false, error: r.result.type === 'errored' ? JSON.stringify(r.result.error) : r.result.type });
      }
      return { done: true, status: 'ended', results };
    }
    const b = await c.batches.retrieve(batchId);
    if (!['completed', 'failed', 'expired', 'cancelled'].includes(b.status)) return { done: false, status: b.status };
    const results = [];
    for (const fileId of [b.output_file_id, b.error_file_id].filter(Boolean)) {
      const text = await (await c.files.content(fileId)).text();
      for (const line of text.split('\n').filter(Boolean)) {
        const r = JSON.parse(line);
        if (r.response && r.response.status_code === 200) results.push({ custom_id: r.custom_id, ok: true, response: r.response.body });
        else results.push({ custom_id: r.custom_id, ok: false, error: JSON.stringify(r.error || (r.response && r.response.body) || 'failed') });
      }
    }
    return { done: true, status: b.status, results };
  }
}

module.exports = { Providers };
