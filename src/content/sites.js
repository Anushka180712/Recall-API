/*
 * Page knowledge for the free-plan helpers (src/content/saver.js), for both
 * chatgpt.com and claude.ai. Like dom.js, every lookup tries several
 * selectors from most to least specific, and every caller copes with null:
 * if a site changes its page, the helpers go quiet and the site works as usual.
 */
(function (root) {
  'use strict';

  const SITES = {
    chatgpt: {
      id: 'chatgpt',
      name: 'ChatGPT',
      hosts: /(?:^|\.)(?:chatgpt\.com|chat\.openai\.com)$/,
      composer: [
        '#prompt-textarea',
        'div[contenteditable="true"].ProseMirror',
        'form [contenteditable="true"][aria-label]',
        'form textarea',
        'main [contenteditable="true"]',
      ],
      send: [
        'button[data-testid="send-button"]',
        'button#composer-submit-button',
        'button[aria-label="Send prompt"]',
        'button[aria-label*="Send"]',
        'form:has([contenteditable="true"]) button[type="submit"]',
        'form:has(textarea) button[type="submit"]',
      ],
      user: ['[data-message-author-role="user"]'],
      assistant: ['[data-message-author-role="assistant"]'],
      streaming: ['button[data-testid="stop-button"]', 'button[aria-label="Stop streaming"]', 'button[aria-label*="Stop generating" i]'],
      conversation: /\/c\/([0-9a-zA-Z][0-9a-zA-Z-]{5,})(?:[/?#]|$)/,
      isPrivate: (url) => url.searchParams.get('temporary-chat') === 'true' || url.searchParams.has('temporary'),
    },
    claude: {
      id: 'claude',
      name: 'Claude',
      hosts: /(?:^|\.)claude\.ai$/,
      composer: [
        '[data-testid="chat-input"][contenteditable="true"]',
        '[data-testid="chat-input"] [contenteditable="true"]',
        'div[contenteditable="true"].ProseMirror',
        'fieldset [contenteditable="true"]',
        'form [contenteditable="true"]',
        'fieldset textarea',
      ],
      send: [
        'button[aria-label="Send message"]',
        'button[aria-label="Send Message"]',
        'button[data-testid="send-button"]',
        'fieldset button[aria-label*="Send" i]',
        'form button[type="submit"]',
      ],
      user: ['[data-testid="user-message"]', '.font-user-message'],
      assistant: ['[data-testid="assistant-message"]', '.font-claude-response', '.font-claude-message', '[data-is-streaming]'],
      streaming: ['[data-is-streaming="true"]', 'button[aria-label="Stop response"]', 'button[aria-label*="Stop" i][aria-label*="respon" i]'],
      conversation: /\/chat\/([0-9a-zA-Z][0-9a-zA-Z-]{5,})(?:[/?#]|$)/,
      isPrivate: (url) => url.searchParams.has('incognito') || /\/incognito/.test(url.pathname),
    },
  };

  function first(list, scope = document) {
    for (const sel of list) {
      try {
        const el = scope.querySelector(sel);
        if (el) return el;
      } catch {
        /* a selector this browser doesn't support (e.g. :has): try the next */
      }
    }
    return null;
  }

  function all(list, scope = document) {
    const seen = new Set();
    for (const sel of list) {
      try {
        for (const el of scope.querySelectorAll(sel)) seen.add(el);
      } catch {
        /* unsupported selector */
      }
    }
    // Keep only the outermost match, in page order.
    const els = [...seen].filter((el) => ![...seen].some((o) => o !== el && o.contains(el)));
    return els.sort((a, b) => (a.compareDocumentPosition(b) & Node.DOCUMENT_POSITION_FOLLOWING ? -1 : 1));
  }

  function textOf(el) {
    return ((el && (el.innerText || el.textContent)) || '').trim();
  }

  function detect(hostname = location.hostname) {
    return Object.values(SITES).find((s) => s.hosts.test(hostname)) || null;
  }

  function create(site) {
    const matches = (node, list) => {
      const btn = node && node.closest && node.closest('button');
      if (!btn) return false;
      return list.some((sel) => {
        try {
          return btn.matches(sel);
        } catch {
          return false;
        }
      });
    };
    return {
      site,
      composer: () => first(site.composer),
      sendButton: () => first(site.send),
      isSendButton: (node) => matches(node, site.send),
      isInComposer(node) {
        const c = first(site.composer);
        return !!(c && node && (c === node || c.contains(node)));
      },
      composerText() {
        const c = first(site.composer);
        if (!c) return '';
        if ('value' in c && typeof c.value === 'string') return c.value;
        return c.innerText || c.textContent || '';
      },
      /** Replace what's in the message box (works for textarea and rich editors, keeps undo). */
      setComposerText(value) {
        const c = first(site.composer);
        if (!c) return false;
        c.focus();
        if ('value' in c && typeof c.value === 'string') {
          const setter = Object.getOwnPropertyDescriptor(Object.getPrototypeOf(c), 'value');
          if (setter && setter.set) setter.set.call(c, value);
          else c.value = value;
          c.dispatchEvent(new Event('input', { bubbles: true }));
          return true;
        }
        const sel = window.getSelection();
        const range = document.createRange();
        range.selectNodeContents(c);
        sel.removeAllRanges();
        sel.addRange(range);
        const ok = value ? document.execCommand('insertText', false, value) : document.execCommand('delete', false);
        if (!ok) {
          c.textContent = value;
          c.dispatchEvent(new InputEvent('input', { bubbles: true, inputType: 'insertText', data: value }));
        }
        return true;
      },
      isStreaming: () => !!first(site.streaming),
      conversationId(href = location.href) {
        try {
          const m = new URL(href, location.origin).pathname.match(site.conversation);
          return m ? m[1] : null;
        } catch {
          return null;
        }
      },
      isPrivate(href = location.href) {
        try {
          return site.isPrivate(new URL(href, location.origin));
        } catch {
          return false;
        }
      },
      /** [{prompt, answer, answerEl}] for the open chat, top to bottom. */
      pairs() {
        const users = all(site.user);
        const answers = all(site.assistant);
        const out = [];
        let u = 0;
        for (const a of answers) {
          // The user message right before this answer in page order.
          let prompt = null;
          while (u < users.length && users[u].compareDocumentPosition(a) & Node.DOCUMENT_POSITION_FOLLOWING) {
            prompt = users[u];
            u++;
          }
          if (prompt) out.push({ prompt: textOf(prompt), answer: textOf(a), answerEl: a });
        }
        return out;
      },
      /** Rough size of the open chat in tokens (~4 characters each). */
      conversationTokens() {
        let chars = 0;
        for (const el of [...all(site.user), ...all(site.assistant)]) chars += textOf(el).length;
        return Math.ceil(chars / 4);
      },
      title() {
        const t = (document.title || '').replace(/\s*[|\-–]\s*(?:ChatGPT|Claude)\s*$/i, '').trim();
        return /^(?:chatgpt|claude|new chat)$/i.test(t) ? '' : t;
      },
    };
  }

  root.RecallSites = { SITES, detect, create, textOf };
})(globalThis);
