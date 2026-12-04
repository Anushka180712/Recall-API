'use strict';
/*
 * Fast token estimate, used before a request is sent (routing, history
 * trimming, savings from compression). Billing always uses the provider's own
 * usage numbers; this only has to be close.
 *
 * ~4 characters per token for Latin text, ~1 token per CJK character, and
 * code/punctuation-dense text tokenises a bit denser than prose.
 */
const CJK = /[぀-ヿ㐀-鿿가-힯]/g;

function estimate(text) {
  if (!text) return 0;
  const s = String(text);
  const cjk = (s.match(CJK) || []).length;
  const rest = s.length - cjk;
  const punct = (s.match(/[{}()[\];=<>]/g) || []).length;
  return Math.ceil(cjk + rest / 4 + punct * 0.25);
}

module.exports = { estimate };
