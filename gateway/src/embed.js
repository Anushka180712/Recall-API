'use strict';
/*
 * Embedders for the semantic cache.
 *
 *  - "openai": text-embedding-3-small ($0.02 per 1M tokens), real semantic
 *    vectors; catches paraphrases with no words in common.
 *  - "local":  the matcher from the Recall browser extension (stemmed TF-IDF
 *    cosine + character trigrams). Free, offline, no network call; catches
 *    re-wordings, typos and re-ordered questions.
 */
const similarity = require('../../src/lib/similarity.js');
const { estimate } = require('./util/tokens');

class LocalEmbedder {
  constructor() { this.name = 'local'; }
  async embed(text) {
    const f = similarity.features(text);
    return { features: { norm: f.norm, tokens: f.tokens, grams: [...f.grams] }, cost: 0 };
  }
  score(a, b) {
    const fa = a.grams instanceof Set ? a : { ...a, grams: new Set(a.grams) };
    const fb = b.grams instanceof Set ? b : { ...b, grams: new Set(b.grams) };
    return similarity.scoreFeatures(fa, fb);
  }
}

class OpenAIEmbedder {
  constructor(client, model = 'text-embedding-3-small') {
    this.name = 'openai';
    this.client = client;
    this.model = model;
  }
  async embed(text) {
    const input = String(text).slice(0, 24000);
    const res = await this.client.embeddings.create({ model: this.model, input });
    const vec = Float32Array.from(res.data[0].embedding);
    const tokens = (res.usage && res.usage.total_tokens) || estimate(input);
    return { vector: vec, cost: (tokens * 0.02) / 1e6 };
  }
  score(a, b) {
    let dot = 0, na = 0, nb = 0;
    const n = Math.min(a.length, b.length);
    for (let i = 0; i < n; i++) { dot += a[i] * b[i]; na += a[i] * a[i]; nb += b[i] * b[i]; }
    return na && nb ? Math.round((dot / Math.sqrt(na * nb)) * 1000) / 1000 : 0;
  }
}

function toBlob(vec) { return new Uint8Array(vec.buffer.slice(vec.byteOffset, vec.byteOffset + vec.byteLength)); }
function fromBlob(blob) {
  const buf = blob instanceof Uint8Array ? blob : new Uint8Array(blob);
  return new Float32Array(buf.buffer.slice(buf.byteOffset, buf.byteOffset + buf.byteLength));
}

module.exports = { LocalEmbedder, OpenAIEmbedder, toBlob, fromBlob };
