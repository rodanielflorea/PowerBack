(function (root) {
  const LOOKAHEAD = 3;
  const COVER = 0.6;
  const MOVED_ON = 0.5;
  const SKIP = 5;
  const MIN_WORDS = 5;
  const MAX_WORDS = 14;
  const KEEP_WORDS = 80;

  function words(text) {
    return String(text || '').toLowerCase().replace(/[’']/g, '').replace(/[^\p{L}\p{N}]+/gu, ' ').trim().split(' ').filter(Boolean);
  }

  function splitSentences(text) {
    const out = [];
    const re = /[^.!?…]+(?:[.!?…]+["')\]]*|$)\s*/g;
    let m;
    while ((m = re.exec(text)) && m[0]) out.push(m[0]);
    const glued = [];
    for (const s of out) {
      const prev = glued.length ? glued[glued.length - 1] : '';
      const cut = /\b(?:e\.g|i\.e|vs|mr|mrs|ms|dr)\.\s*$/i.test(prev) || (/\d\.$/.test(prev) && /^\d/.test(s));
      if (glued.length && (cut || words(s).length < 2)) glued[glued.length - 1] += s;
      else glued.push(s);
    }
    return glued;
  }

  const OPENERS = /^\s+(?:and|but|so|because|which|while|since|although|though|instead|unless|whereas)\b/i;

  function splitGroups(text) {
    const out = [];
    for (const sentence of splitSentences(text)) {
      const raw = [];
      let last = 0;
      const re = /[,;:\u2014\u2013]["')\]]*\s+|\s+(?=\S)/g;
      let m;
      while ((m = re.exec(sentence))) {
        const cut = m.index + m[0].length;
        const punct = /^[,;:\u2014\u2013]/.test(m[0]);
        if (punct || OPENERS.test(sentence.slice(m.index))) {
          const at = punct ? cut : m.index;
          if (at > last) { raw.push(sentence.slice(last, at)); last = at; }
        }
      }
      raw.push(sentence.slice(last));
      const merged = [];
      for (const piece of raw.filter(Boolean)) {
        const prev = merged.length ? merged[merged.length - 1] : null;
        if (prev !== null && (words(prev).length < MIN_WORDS || words(piece).length < MIN_WORDS - 1)) merged[merged.length - 1] += piece;
        else merged.push(piece);
      }
      if (merged.length > 1 && words(merged[merged.length - 1]).length < MIN_WORDS) merged[merged.length - 2] += merged.pop();
      for (const g of merged) out.push(...halve(g));
    }
    return out;
  }

  const BREAK_BEFORE = /^(?:and|but|so|because|which|while|since|although|though|instead|unless|whereas|with|without|for|to|in|on|at|by|from|into|after|before|until|when|where|who|that|if|then|or)\b/i;

  function halve(g) {
    const n = words(g).length;
    if (n <= MAX_WORDS) return [g];
    const spaces = [];
    const re = /\s+(?=\S)/g;
    let m;
    while ((m = re.exec(g))) spaces.push({ at: m.index + m[0].length, natural: /[,;:—–]["')\]]*$/.test(g.slice(0, m.index)) || BREAK_BEFORE.test(g.slice(m.index + m[0].length)) });
    if (!spaces.length) return [g];
    const mid = g.length / 2;
    const nearest = (list) => list.reduce((a, b) => (Math.abs(b.at - mid) < Math.abs(a.at - mid) ? b : a));
    const good = spaces.filter((s) => s.natural && words(g.slice(0, s.at)).length >= MIN_WORDS && words(g.slice(s.at)).length >= MIN_WORDS);
    const at = (good.length ? nearest(good) : nearest(spaces)).at;
    return halve(g.slice(0, at)).concat(halve(g.slice(at)));
  }

  const NUMBER_WORDS = new Set(('zero one two three four five six seven eight nine ten eleven twelve thirteen fourteen fifteen ' +
    'sixteen seventeen eighteen nineteen twenty thirty forty fifty sixty seventy eighty ninety hundred thousand million ' +
    'billion percent point oh').split(' '));
  function isNumberish(w) { return /^\d/.test(w) || NUMBER_WORDS.has(w); }

  function stem(w) { return w.length > 4 ? w.replace(/(?:ing|ed|es|s)$/, '') : w; }

  function near(a, b, max) {
    if (Math.abs(a.length - b.length) > max) return false;
    let prev = Array.from({ length: b.length + 1 }, (_, i) => i);
    for (let i = 1; i <= a.length; i++) {
      const row = [i];
      let best = i;
      for (let j = 1; j <= b.length; j++) {
        row[j] = Math.min(prev[j] + 1, row[j - 1] + 1, prev[j - 1] + (a[i - 1] === b[j - 1] ? 0 : 1));
        best = Math.min(best, row[j]);
      }
      if (best > max) return false;
      prev = row;
    }
    return prev[b.length] <= max;
  }

  function same(a, b) {
    if (a === b) return true;
    const x = stem(a), y = stem(b);
    if (x === y) return true;
    const len = Math.min(x.length, y.length);
    return len >= 4 && near(x, y, len >= 8 ? 2 : 1);
  }

  function key(group) { return group.filter((w) => !isNumberish(w)); }

  function cover(group, heard) {
    let j = 0, n = 0, end = 0;
    for (let i = 0; i < heard.length && j < group.length; i++) {
      if (isNumberish(heard[i])) continue;
      for (let k = j; k < Math.min(group.length, j + SKIP); k++) {
        if (same(group[k], heard[i])) { n++; j = k + 1; end = i + 1; break; }
      }
    }
    return { n, end, reached: j };
  }

  function needed(len) { return len <= 2 ? len : Math.max(2, Math.ceil(len * COVER)); }

  function isRead(len, c) {
    const tail = len >= 10 ? 2 : 1;
    return c.n >= needed(len) && c.reached >= len - tail + 1;
  }

  function started(next, heard) {
    return !!next && next.length > 0 && cover(next.slice(0, 3), heard).n >= Math.min(2, next.length);
  }

  function advance(groups, pos, heard) {
    const keys = groups.map(key);
    let best = null, from = 0;
    for (;;) {
      let hit = null;
      for (let i = pos; i < Math.min(groups.length, pos + LOOKAHEAD); i++) {
        const g = keys[i];
        if (!g.length) continue;
        const c = cover(g, heard.slice(from));
        if (isRead(g.length, c)) { hit = { pos: i + 1, used: from + c.end }; break; }
        if (c.n >= Math.ceil(g.length * MOVED_ON) && started(keys[i + 1], heard.slice(from + c.end))) {
          hit = { pos: i + 1, used: from + c.end };
          break;
        }
      }
      if (!hit) return best;
      best = hit; pos = hit.pos; from = hit.used;
    }
  }

  const api = { words, splitSentences, splitGroups, cover, advance, same };
  if (typeof module !== 'undefined' && module.exports) { module.exports = api; return; }

  let cur = null;
  let finals = [];
  let interimUsed = 0;

  function paint() {
    if (!cur) return;
    cur.spans.forEach((group, i) => group.forEach((el) => {
      el.classList.toggle('read-done', i < cur.pos);
      el.classList.toggle('read-now', i === cur.pos);
    }));
  }

  function setPos(pos) {
    if (!cur) return;
    cur.pos = Math.max(0, Math.min(cur.spans.length, pos));
    paint();
  }

  const EYE_DEFAULT = 0.3;
  const EYE_MIN = 0.12, EYE_MAX = 0.7;
  let eye = EYE_DEFAULT;

  function scroller(el) {
    for (let n = el && el.parentElement; n; n = n.parentElement) {
      const o = getComputedStyle(n).overflowY;
      if ((o === 'auto' || o === 'scroll') && n.scrollHeight > n.clientHeight + 1) return n;
    }
    return null;
  }
  function lineTop(el) {
    const rects = el.getClientRects();
    return (rects.length ? rects[0] : el.getBoundingClientRect()).top;
  }
  function nowEl() {
    if (!cur || !cur.spans.length) return null;
    return cur.spans[Math.min(cur.pos, cur.spans.length - 1)][0];
  }
  function keepEyeLine() {
    const el = nowEl();
    const box = el && scroller(el);
    if (!box) return;
    const c = box.getBoundingClientRect();
    const delta = lineTop(el) - (c.top + c.height * eye);
    if (delta > 4) glideTo(box, box.scrollTop + delta);
  }

  const GLIDE_MS_PER_PX = 28;
  const GLIDE_MIN_MS = 500, GLIDE_MAX_MS = 1400;
  let glide = null;
  function glideTo(box, top) {
    const max = box.scrollHeight - box.clientHeight;
    const to = Math.max(0, Math.min(max, top));
    const from = box.scrollTop;
    if (Math.abs(to - from) < 1) return;
    if (glide) cancelAnimationFrame(glide.raf);
    const ms = Math.max(GLIDE_MIN_MS, Math.min(GLIDE_MAX_MS, Math.abs(to - from) * GLIDE_MS_PER_PX));
    const g = { box, from, to, t0: performance.now(), ms, raf: 0, last: from };
    glide = g;
    const step = (now) => {
      if (glide !== g) return;
      if (Math.abs(box.scrollTop - g.last) > 2) { glide = null; return; }
      const k = Math.min(1, (now - g.t0) / g.ms);
      const eased = k < 0.5 ? 2 * k * k : 1 - Math.pow(-2 * k + 2, 2) / 2;
      box.scrollTop = g.from + (g.to - g.from) * eased;
      g.last = box.scrollTop;
      if (k < 1) g.raf = requestAnimationFrame(step);
      else glide = null;
    };
    g.raf = requestAnimationFrame(step);
  }
  function setEyeLineAt(el) {
    const box = scroller(el);
    if (!box) return;
    const c = box.getBoundingClientRect();
    eye = Math.max(EYE_MIN, Math.min(EYE_MAX, (lineTop(el) - c.top) / c.height));
  }

  function attach(rootEl) {
    if (!rootEl) return;
    const SKIP = 'pre, code, svg, table, .mermaid-block, .listen-chip, .answer-code-actions, button';
    const walker = document.createTreeWalker(rootEl, NodeFilter.SHOW_TEXT, {
      acceptNode: (n) => (!n.nodeValue.trim() || (n.parentElement && n.parentElement.closest(SKIP)) ? NodeFilter.FILTER_REJECT : NodeFilter.FILTER_ACCEPT),
    });
    const nodes = [];
    while (walker.nextNode()) nodes.push(walker.currentNode);
    const spans = [], sentences = [];
    let open = null;
    for (const node of nodes) {
      const frag = document.createDocumentFragment();
      const block = node.parentElement.closest('p, li, h1, h2, h3, h4, blockquote, div');
      for (const piece of splitGroups(node.nodeValue)) {
        const el = document.createElement('span');
        el.className = 'read-s';
        el.textContent = piece;
        frag.appendChild(el);
        const w = words(piece);
        if (open && open.block === block && !open.ended) {
          spans[open.i].push(el);
          sentences[open.i] = sentences[open.i].concat(w);
          open.ended = groupEnds(piece, sentences[open.i]);
        } else {
          spans.push([el]);
          sentences.push(w);
          open = { i: spans.length - 1, block, ended: groupEnds(piece, w) };
        }
        const i = open.i;
        el.addEventListener('click', () => {
          if (!cur || cur.spans !== spans) return;
          setEyeLineAt(el);
          setPos(i + 1); finals = []; interimUsed = 0;
          keepEyeLine();
        });
      }
      node.parentNode.replaceChild(frag, node);
    }
    if (cur) cur.spans.forEach((g) => g.forEach((el) => el.classList.remove('read-now')));
    cur = spans.length ? { spans, sentences, pos: 0 } : null;
    finals = []; interimUsed = 0;
    paint();
  }

  function groupEnds(piece, w) {
    return /[.!?…,;:\u2014\u2013]["')\]]*\s*$/.test(piece) || w.length >= MIN_WORDS;
  }

  function heard(text, isFinal) {
    const w = words(text);
    const fresh = w.slice(Math.min(interimUsed, w.length));
    if (cur && cur.pos < cur.sentences.length) {
      const all = finals.concat(fresh);
      const r = advance(cur.sentences, cur.pos, all);
      if (r) {
        const fromInterim = Math.max(0, r.used - finals.length);
        finals = finals.slice(Math.min(r.used, finals.length));
        if (!isFinal) interimUsed += fromInterim;
        else fresh.splice(0, fromInterim);
        setPos(r.pos);
        try { keepEyeLine(); } catch {}
      }
    }
    if (isFinal) {
      finals = finals.concat(fresh).slice(-KEEP_WORDS);
      interimUsed = 0;
    }
  }

  function reset() { finals = []; interimUsed = 0; }

  root.ReadMarker = { attach, heard, reset };
})(typeof window !== 'undefined' ? window : globalThis);
