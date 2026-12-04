/*
 * Prompt trimming: removes words that cost tokens but don't change the answer.
 *
 * Chat apps count usage by tokens or by message length, and the whole chat is
 * re-read on every turn, so a shorter prompt is cheaper twice: once now and
 * once on every later message in the same chat.
 *
 * The rules are deliberately conservative. They only remove:
 *   - greetings at the start ("Hi ChatGPT!", "Hello Claude,"),
 *   - polite openers that wrap a request ("Could you please", "I was wondering if you could"),
 *   - sign-offs at the end ("Thanks in advance!", "I appreciate your help."),
 *   - a short list of filler words ("basically", "literally", "kind of"),
 *   - sentences repeated word for word, and extra blank lines and spaces.
 * Code (``` fences and `inline`), quoted text and anything that isn't English
 * are left alone. The result is always shown to you before it replaces your text.
 */
(function (root, factory) {
  if (typeof module === 'object' && module.exports) module.exports = factory();
  else root.RecallDefine('trim', [], factory);
})(typeof globalThis !== 'undefined' ? globalThis : this, function () {
  'use strict';

  const NAMES = '(?:chat\\s?gpt|gpt|claude|there|assistant|ai|bot|everyone|friend|buddy)';
  const GREETING_RE = new RegExp(
    `^(?:(?:hi|hello|hey|hiya|greetings|good (?:morning|afternoon|evening)|dear)(?:\\s+${NAMES})?)\\s*[!,.:;-]*\\s+`,
    'i'
  );
  const HOPE_RE = /^(?:i hope (?:you(?:'| a)re|you are) (?:doing )?(?:well|good|great|fine)(?: today)?|how are you(?: doing)?(?: today)?)\s*[!,.?;-]*\s+/i;

  // Openers that wrap a request. Order matters: longest first.
  const OPENERS = [
    'i was wondering if you could (?:please |kindly )?',
    'i was hoping you could (?:please |kindly )?',
    'i would (?:really )?(?:like|love) (?:for )?you to (?:please )?',
    "i'd (?:really )?(?:like|love) (?:for )?you to (?:please )?",
    'i want you to (?:please )?',
    'i need you to (?:please )?',
    'would you (?:be so kind as to|mind) ',
    '(?:can|could|would|will) you (?:please |kindly |possibly )?(?:help me )?',
    'please (?:help me )?',
    'kindly ',
  ];
  const OPENER_RE = new RegExp(`^(?:${OPENERS.join('|')})`, 'i');

  const SIGNOFF_RE = new RegExp(
    '(?:^|\\s+)(?:' +
      [
        '(?:thanks|thank you|thx|ty)(?: (?:so|very) much| a lot| a ton)?(?: in advance)?(?: for (?:your|the|any) help)?',
        'many thanks',
        'i (?:really )?appreciate (?:it|your help|any help|the help)',
        'any help (?:is|would be) (?:greatly |much )?appreciated',
        'cheers',
        'best regards',
        'regards',
      ].join('|') +
      ')(?:\\s*[!.:)\\-]*\\s*(?:[:;]-?\\)|🙏|😊|🙂)?)*\\s*$',
    'i'
  );

  const FILLERS = ['basically', 'literally', 'honestly', 'kind of', 'sort of', 'you know,', 'like, ', 'just wondering,'];
  const FILLER_RE = new RegExp(`\\b(?:${FILLERS.map((f) => f.replace(/[,]/g, ',').replace(/\s+/g, '\\s+')).join('|')})\\s*`, 'gi');

  // Mostly ASCII letters and a few common English words: otherwise skip.
  function looksEnglish(s) {
    const letters = s.replace(/[^\p{L}]/gu, '');
    if (!letters) return false;
    const ascii = letters.replace(/[^A-Za-z]/g, '').length / letters.length;
    if (ascii < 0.9) return false;
    return /\b(?:the|a|an|is|are|to|of|and|how|what|why|can|you|i|in|for|with|me|my|do|please)\b/i.test(s);
  }

  /**
   * Split text into parts we may edit and parts we must keep exactly:
   * code fences, inline code and quoted strings.
   */
  function protect(text) {
    const parts = [];
    const re = /```[\s\S]*?(?:```|$)|`[^`\n]*`|"[^"\n]{1,400}"|“[^”\n]{1,400}”/g;
    let last = 0;
    for (const m of text.matchAll(re)) {
      if (m.index > last) parts.push({ edit: true, s: text.slice(last, m.index) });
      parts.push({ edit: false, s: m[0] });
      last = m.index + m[0].length;
    }
    if (last < text.length) parts.push({ edit: true, s: text.slice(last) });
    return parts;
  }

  function words(s) {
    return (s.match(/\S+/g) || []).length;
  }

  /** Rough token count: ~4 characters per token for English, the usual rule of thumb. */
  function tokens(s) {
    return Math.ceil(String(s || '').length / 4);
  }

  function capitalise(s) {
    return s.replace(/^(\s*)([a-z])/, (_, sp, c) => sp + c.toUpperCase());
  }

  /**
   * @param {string} input
   * @returns {{text: string, changed: boolean, before: {words: number, tokens: number},
   *            after: {words: number, tokens: number}, savedWords: number, savedTokens: number, edits: string[]}}
   */
  function trim(input) {
    const original = String(input || '');
    const edits = [];
    const result = (text) => {
      const before = { words: words(original), tokens: tokens(original) };
      const after = { words: words(text), tokens: tokens(text) };
      return {
        text,
        changed: text !== original,
        before,
        after,
        savedWords: Math.max(0, before.words - after.words),
        savedTokens: Math.max(0, before.tokens - after.tokens),
        edits,
      };
    };
    if (!original.trim()) return result(original);

    const plain = protect(original).filter((p) => p.edit).map((p) => p.s).join(' ');
    if (!looksEnglish(plain)) return result(original);

    const parts = protect(original);
    let questionToInstruction = false;
    const first = parts.findIndex((p) => p.edit && p.s.trim());
    const lastIdx = parts.length - 1 - [...parts].reverse().findIndex((p) => p.edit && p.s.trim());

    for (let i = 0; i < parts.length; i++) {
      const p = parts[i];
      if (!p.edit) continue;
      let s = p.s;

      const f = s.replace(FILLER_RE, '');
      if (f !== s) {
        edits.push('filler words');
        s = f;
      }

      if (i === first) {
        const lead = s.match(/^\s*/)[0];
        let body = s.slice(lead.length);
        let again = true;
        while (again) {
          again = false;
          for (const [re, label] of [[GREETING_RE, 'greeting'], [HOPE_RE, 'small talk']]) {
            const m = body.match(re);
            if (m && body.length > m[0].length + 8) {
              body = body.slice(m[0].length);
              edits.push(label);
              again = true;
            }
          }
        }
        const m = body.match(OPENER_RE);
        // Only when a real request follows ("Could you explain X?"), never on its own.
        if (m && /^[a-z]+\b/i.test(body.slice(m[0].length)) && words(body.slice(m[0].length)) >= 3) {
          body = body.slice(m[0].length);
          // "Could you explain X?" -> "Explain X." reads better as an instruction.
          if (/^(?:can|could|would|will) you/i.test(m[0])) questionToInstruction = true;
          edits.push('polite opener');
        }
        s = lead + body;
      }

      if (i === lastIdx) {
        const before = s;
        let prev;
        do {
          prev = s;
          s = s.replace(SIGNOFF_RE, '');
        } while (s !== prev && s.trim());
        if (!s.trim() && i === first) s = before; // the whole message was a thank-you: leave it
        else if (s !== before) edits.push('sign-off');
      }

      parts[i].s = s;
    }

    let text = parts.map((p) => p.s).join('');

    // Sentences repeated word for word (common after pasting twice).
    const seen = new Set();
    let dup = false;
    text = text.replace(/[^.!?\n]+[.!?]+(?=\s|$)/g, (sentence) => {
      const key = sentence.trim().toLowerCase().replace(/\s+/g, ' ');
      if (key.length < 15) return sentence;
      if (seen.has(key)) {
        dup = true;
        return '';
      }
      seen.add(key);
      return sentence;
    });
    if (dup) edits.push('repeated sentence');

    // Whitespace outside code: trailing spaces, runs of spaces, 3+ newlines.
    const tidy = protect(text)
      .map((p) => (p.edit ? p.s.replace(/[ \t]+\n/g, '\n').replace(/\n{3,}/g, '\n\n').replace(/[ \t]{2,}/g, ' ').replace(/ +([,.!?;:])/g, '$1') : p.s))
      .join('')
      .trim();
    if (tidy.length < text.trim().length && !edits.length) edits.push('extra spaces');
    text = tidy;

    if (!text) return result(original);
    if (edits.length) text = capitalise(text);
    // Only a single-sentence request: "Could you explain X?" -> "Explain X."
    if (questionToInstruction && !/[?]\s*\S/.test(text.replace(/```[\s\S]*?```/g, ''))) text = text.replace(/\?\s*$/, '.');
    return result(text);
  }

  return { trim, tokens, words, looksEnglish };
});
