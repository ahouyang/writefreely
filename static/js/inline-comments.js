/*
 * Comments on a passage of a post (home server fork; see comments.go).
 *
 * Each passage comment stores what was quoted, not where: the quoted text, up to 32 characters
 * before and after it (prefix/suffix) and the index of the paragraph it was in. This script finds
 * the passage again in the post as it is now (exact text + context, then a close match for small
 * edits), highlights it, and shows its thread beside it (wide screens) or in a panel at the bottom
 * (phones). Comments whose passage can't be found stay in the list under the post, marked "on text
 * that's since changed". The post's HTML from the server is never changed.
 *
 * Desktop: select text within one paragraph, then "Comment". Touch screens: tap a paragraph, then
 * its 💬 button, to comment on the whole paragraph.
 *
 * Clean reading: the "comments on/off" switch (or the c key) hides everything comment-related. The
 * choice is kept in this browser's localStorage; a script in the page <head> applies it before
 * anything is drawn.
 *
 * Plain script, no build step. Text handling is whitespace-normalised the same way as the server
 * (annotNormalize in comments.go): every run of whitespace counts as one space.
 */
(function (root) {
	'use strict';

	var BLOCK_SEL = 'p,h1,h2,h3,h4,h5,h6,li,blockquote,pre,dt,dd,figcaption,td,th';
	var CTX = 32;            // characters of prefix/suffix stored
	var MAX_QUOTE = 4000;    // matches maxAnchorQuoteLen in comments.go
	var STORE_KEY = 'wf-comments';
	var OFF_CLASS = 'wf-comments-off';

	// ─── Text (no DOM; exported for tests) ────────────────────────────────────

	function isWS(ch) {
		return /\s/.test(ch);
	}

	function normalize(s) {
		var out = '', pending = false;
		for (var i = 0; i < s.length; i++) {
			var c = s.charAt(i);
			if (isWS(c)) { pending = true; continue; }
			if (pending && out.length) out += ' ';
			pending = false;
			out += c;
		}
		if (pending && out.length) out += ' ';
		return out;
	}

	// Don't cut a surrogate pair in half when slicing context.
	function safeSlice(s, a, b) {
		a = Math.max(0, a);
		b = Math.min(s.length, b);
		if (a > 0 && a < s.length && /[\udc00-\udfff]/.test(s.charAt(a))) a++;
		if (b > 0 && b < s.length && /[\udc00-\udfff]/.test(s.charAt(b))) b--;
		return a < b ? s.slice(a, b) : '';
	}

	// The anchor fields for [start, end) of a block's text, trimmed of edge spaces.
	function anchorFor(texts, block, start, end) {
		var t = texts[block];
		while (start < end && t.charAt(start) === ' ') start++;
		while (end > start && t.charAt(end - 1) === ' ') end--;
		if (start >= end) return null;
		return {
			quote: t.slice(start, end),
			prefix: safeSlice(t, start - CTX, start),
			suffix: safeSlice(t, end, end + CTX),
			block: block,
			start: start,
			end: end
		};
	}

	function commonSuffixLen(a, b) {
		var n = 0;
		while (n < a.length && n < b.length && a.charAt(a.length - 1 - n) === b.charAt(b.length - 1 - n)) n++;
		return n;
	}

	function commonPrefixLen(a, b) {
		var n = 0;
		while (n < a.length && n < b.length && a.charAt(n) === b.charAt(n)) n++;
		return n;
	}

	function contextScore(texts, c, a) {
		var t = texts[c.block];
		var s = commonSuffixLen(t.slice(Math.max(0, c.start - CTX * 2), c.start), a.prefix || '') +
			commonPrefixLen(t.slice(c.end, c.end + CTX * 2), a.suffix || '');
		if (c.block === a.block) s += 0.5;
		return s - Math.abs(c.block - (a.block || 0)) * 0.0001;
	}

	// Edit distance of pat against the best-matching substring of text (Sellers' algorithm).
	// Returns {start, end, dist} or null if nothing is within k edits.
	function approxSearch(text, pat, k) {
		var m = pat.length, n = text.length, i, j;
		if (!m || n < m - k) return null;
		var col = new Array(m + 1), prev = new Array(m + 1);
		for (i = 0; i <= m; i++) prev[i] = i;
		var best = k + 1, bestEnd = -1;
		for (j = 1; j <= n; j++) {
			col[0] = 0;
			var tc = text.charAt(j - 1);
			for (i = 1; i <= m; i++) {
				var cost = pat.charAt(i - 1) === tc ? 0 : 1;
				col[i] = Math.min(prev[i - 1] + cost, prev[i] + 1, col[i - 1] + 1);
			}
			if (col[m] < best) { best = col[m]; bestEnd = j; }
			var tmp = prev; prev = col; col = tmp;
		}
		if (bestEnd < 0) return null;
		// Find where that match starts: align the reversed pattern against the text before bestEnd.
		var lo = Math.max(0, bestEnd - m - k);
		var rt = text.slice(lo, bestEnd).split('').reverse().join('');
		var rp = pat.split('').reverse().join('');
		var rows = [];
		for (i = 0; i <= m; i++) { rows[i] = [i]; }
		for (j = 1; j <= rt.length; j++) rows[0][j] = j;
		for (i = 1; i <= m; i++) {
			for (j = 1; j <= rt.length; j++) {
				var c2 = rp.charAt(i - 1) === rt.charAt(j - 1) ? 0 : 1;
				rows[i][j] = Math.min(rows[i - 1][j - 1] + c2, rows[i - 1][j] + 1, rows[i][j - 1] + 1);
			}
		}
		var bj = 0, bd = Infinity;
		for (j = 0; j <= rt.length; j++) {
			if (rows[m][j] < bd || (rows[m][j] === bd && Math.abs(j - m) < Math.abs(bj - m))) { bd = rows[m][j]; bj = j; }
		}
		return { start: bestEnd - bj, end: bestEnd, dist: bd };
	}

	// Find an anchor in the post's blocks (texts: normalised text of each block).
	// Returns {block, start, end, how: 'exact'|'close'} or null (orphaned).
	function locate(texts, a) {
		var q = a && a.quote;
		if (!q) return null;
		var cands = [], b, i;
		for (b = 0; b < texts.length; b++) {
			for (i = texts[b].indexOf(q); i >= 0; i = texts[b].indexOf(q, i + 1)) {
				cands.push({ block: b, start: i, end: i + q.length, how: 'exact' });
			}
		}
		if (cands.length) {
			var best = null, bestScore = -Infinity;
			for (i = 0; i < cands.length; i++) {
				var s = contextScore(texts, cands[i], a);
				if (s > bestScore) { bestScore = s; best = cands[i]; }
			}
			return best;
		}
		// No exact match: a close one (a typo fixed, a word changed) for quotes long enough to judge.
		if (q.length < 12) return null;
		var k = Math.max(1, Math.floor(q.length * 0.15));
		var order = [];
		for (b = 0; b < texts.length; b++) order.push(b);
		var home = Math.min(Math.max(a.block || 0, 0), texts.length - 1);
		order.sort(function (x, y) { return Math.abs(x - home) - Math.abs(y - home); });
		var work = 0, found = null;
		for (i = 0; i < order.length; i++) {
			b = order[i];
			work += texts[b].length * q.length;
			if (work > 2e7 && Math.abs(b - home) > 2) break; // very long post: stay near the paragraph
			var r = approxSearch(texts[b], q, k);
			if (!r) continue;
			var cand = { block: b, start: r.start, end: r.end, how: 'close', dist: r.dist };
			if (!found || r.dist < found.dist ||
				(r.dist === found.dist && contextScore(texts, cand, a) > contextScore(texts, found, a))) {
				found = cand;
			}
		}
		if (!found) return null;
		// Trim edge spaces the fuzzy match may have picked up.
		var t = texts[found.block];
		while (found.start < found.end && t.charAt(found.start) === ' ') found.start++;
		while (found.end > found.start && t.charAt(found.end - 1) === ' ') found.end--;
		return found.start < found.end ? found : null;
	}

	var api = {
		normalize: normalize,
		locate: locate,
		approxSearch: approxSearch,
		anchorFor: anchorFor,
		CTX: CTX,
		MAX_QUOTE: MAX_QUOTE
	};

	if (typeof module === 'object' && module.exports) {
		module.exports = api;
	}
	if (!root || !root.document) return;
	root.WFInlineComments = api;

	// ─── DOM ──────────────────────────────────────────────────────────────────

	var doc = root.document;
	var html = doc.documentElement;
	var content, comments, blocks, texts;
	var cfg = {};
	var threads = [];      // {key, block, start, end, ids: [comment id], marks: [mark]}
	var threadOf = {};     // comment id -> thread
	var anchored = false;
	var panel, selBtn, paraBtn, openThread = null;
	var touch = false;

	function isOff() {
		return html.classList.contains(OFF_CLASS);
	}

	function isUI(node) {
		return node.nodeType === 1 && node.hasAttribute && node.hasAttribute('data-wf-ui');
	}

	// The block's normalised text, and for each character the text node and offset it came from
	// (a space from <br> has no node).
	function indexBlock(block) {
		var text = '', map = [], pending = null;
		function walk(node) {
			for (var ch = node.firstChild; ch; ch = ch.nextSibling) {
				if (ch.nodeType === 3) {
					var v = ch.nodeValue;
					for (var i = 0; i < v.length; i++) {
						var c = v.charAt(i);
						if (isWS(c)) { if (!pending) pending = [ch, i]; continue; }
						if (pending && text.length) { text += ' '; map.push(pending); }
						pending = null;
						text += c;
						map.push([ch, i]);
					}
				} else if (ch.nodeType === 1) {
					if (isUI(ch)) continue;
					if (ch.nodeName === 'BR' || ch.nodeName === 'IMG') { if (!pending) pending = [null, 0]; continue; }
					walk(ch);
				} else if (ch.nodeType === 11) {
					walk(ch);
				}
			}
		}
		walk(block);
		if (pending && text.length) { text += ' '; map.push(pending); }
		return { text: text, map: map };
	}

	function findBlocks() {
		var all = content.querySelectorAll(BLOCK_SEL), out = [];
		for (var i = 0; i < all.length; i++) {
			if (!all[i].querySelector(BLOCK_SEL)) out.push(all[i]);
		}
		return out;
	}

	function blockOf(node) {
		var el = node && (node.nodeType === 1 ? node : node.parentElement);
		var b = el && el.closest ? el.closest(BLOCK_SEL) : null;
		var i = b ? blocks.indexOf(b) : -1;
		return i;
	}

	// Normalised offset within block bi of a DOM position.
	function offsetIn(bi, node, offset) {
		var r = doc.createRange();
		r.setStart(blocks[bi], 0);
		r.setEnd(node, offset);
		var n = indexBlock(r.cloneContents()).text.length;
		return Math.min(n, texts[bi].length);
	}

	// Anchor for a DOM Range, or {error} when it can't be commented on.
	function anchorFromRange(r) {
		var b1 = blockOf(r.startContainer), b2 = blockOf(r.endContainer);
		var s, e;
		if (b1 >= 0 && b2 >= 0 && b1 !== b2) {
			// Triple-click and similar end the range at the start of the next paragraph.
			if (offsetIn(b2, r.endContainer, r.endOffset) === 0) {
				b2 = b1;
				s = offsetIn(b1, r.startContainer, r.startOffset);
				e = texts[b1].length;
			} else if (offsetIn(b1, r.startContainer, r.startOffset) >= texts[b1].length) {
				b1 = b2;
				s = 0;
				e = offsetIn(b2, r.endContainer, r.endOffset);
			} else {
				return { error: 'Select text within one paragraph to comment on it.' };
			}
		} else if (b1 < 0 || b2 < 0) {
			return null;
		} else {
			s = offsetIn(b1, r.startContainer, r.startOffset);
			e = offsetIn(b1, r.endContainer, r.endOffset);
		}
		var a = anchorFor(texts, b1, s, e);
		if (!a) return null;
		if (a.quote.length > MAX_QUOTE) return { error: 'That passage is too long to comment on. Select less.' };
		return a;
	}

	// Wrap [start, end) of a block's text in <mark> elements, one per text node it touches.
	function wrap(bi, start, end, key) {
		var idx = indexBlock(blocks[bi]), segs = [], i;
		for (i = start; i < end && i < idx.map.length; i++) {
			var m = idx.map[i];
			if (!m[0]) continue;
			var last = segs[segs.length - 1];
			if (last && last.node === m[0]) last.end = m[1] + 1;
			else segs.push({ node: m[0], start: m[1], end: m[1] + 1 });
		}
		var marks = [];
		for (i = 0; i < segs.length; i++) {
			var n = segs[i].node;
			if (segs[i].end < n.nodeValue.length) n.splitText(segs[i].end);
			if (segs[i].start > 0) n = n.splitText(segs[i].start);
			var mark = doc.createElement('mark');
			mark.className = 'wf-annot';
			mark.setAttribute('data-thread', key);
			n.parentNode.insertBefore(mark, n);
			mark.appendChild(n);
			marks.push(mark);
		}
		return marks;
	}

	function anchorComments() {
		if (anchored) return;
		anchored = true;
		var els = comments.querySelectorAll('.comment[data-quote]'), byKey = {}, i;
		for (i = 0; i < els.length; i++) {
			var el = els[i];
			var a = {
				quote: el.getAttribute('data-quote'),
				prefix: el.getAttribute('data-prefix') || '',
				suffix: el.getAttribute('data-suffix') || '',
				block: parseInt(el.getAttribute('data-block'), 10) || 0
			};
			var id = el.id.replace('comment-', '');
			var loc = locate(texts, a);
			var orphan = el.querySelector('.annot-orphan');
			if (!loc) {
				el.classList.add('annot-orphaned');
				if (orphan) orphan.hidden = false;
				continue;
			}
			var key = loc.block + ':' + loc.start + ':' + loc.end;
			var t = byKey[key];
			if (!t) {
				t = byKey[key] = { key: key, block: loc.block, start: loc.start, end: loc.end, ids: [], marks: [] };
				threads.push(t);
			}
			t.ids.push(id);
			threadOf[id] = t;
		}
		for (i = 0; i < threads.length; i++) {
			var th = threads[i];
			th.marks = wrap(th.block, th.start, th.end, th.key);
			if (th.marks.length) {
				var endMark = th.marks[th.marks.length - 1];
				endMark.classList.add('wf-annot-end');
				endMark.setAttribute('data-count', th.ids.length);
				endMark.setAttribute('title', th.ids.length + (th.ids.length === 1 ? ' comment' : ' comments'));
			}
		}
	}

	function threadByKey(key) {
		for (var i = 0; i < threads.length; i++) if (threads[i].key === key) return threads[i];
		return null;
	}

	// ─── Thread panel ────────────────────────────────────────────────────────

	function el(tag, attrs, text) {
		var e = doc.createElement(tag);
		for (var k in attrs) if (attrs.hasOwnProperty(k)) e.setAttribute(k, attrs[k]);
		if (text != null) e.textContent = text;
		return e;
	}

	function hidden(name, value) {
		return el('input', { type: 'hidden', name: name, value: value });
	}

	function closeThread() {
		if (!panel) return;
		panel.hidden = true;
		panel.innerHTML = '';
		if (openThread && openThread.marks) {
			for (var i = 0; i < openThread.marks.length; i++) openThread.marks[i].classList.remove('wf-annot-active');
		}
		openThread = null;
		html.classList.remove('wf-sheet-open');
	}

	function wideLayout() {
		var r = content.getBoundingClientRect();
		return r.right + 24 + 280 <= doc.documentElement.clientWidth - 8;
	}

	// Phones: while someone is typing in the sheet and the on-screen keyboard is up, pin the sheet
	// to the bottom of the visible area. iOS doesn't shrink the layout viewport for the keyboard, so
	// the normal fixed bottom:0 sheet sits behind it. In that state the sheet is placed in page
	// coordinates (absolute, top = bottom of the visual viewport minus its height), which behaves
	// the same in every browser, and it's re-placed on every viewport resize and scroll. At any other
	// time (no keyboard, pinch-zoomed, not typing) the sheet is left to the stylesheet: fixed at the
	// bottom of the screen.
	var KEYBOARD_MIN = 150; // px of the screen the keyboard must take before we treat it as open

	function keyboardOpen() {
		var vv = root.visualViewport, area = doc.activeElement;
		if (!vv || !area || area.nodeName !== 'TEXTAREA' || !panel.contains(area)) return false;
		if (vv.scale && Math.abs(vv.scale - 1) > 0.01) return false; // pinch-zoomed: leave it alone
		return root.innerHeight - vv.height > KEYBOARD_MIN;
	}

	function fitSheet() {
		if (!panel || panel.hidden || panel.className.indexOf('wf-sheet') !== 0) return;
		var vv = root.visualViewport;
		if (!keyboardOpen()) {
			panel.className = 'wf-sheet';
			panel.style.top = panel.style.maxHeight = '';
			return;
		}
		panel.className = 'wf-sheet wf-sheet-kb';
		panel.style.maxHeight = Math.floor(vv.height * 0.85) + 'px';
		var pageTop = vv.pageTop != null ? vv.pageTop : root.pageYOffset + vv.offsetTop;
		panel.style.top = Math.round(pageTop + vv.height - panel.offsetHeight) + 'px';
		panel.scrollTop = panel.scrollHeight; // keep the textarea (at the end of the sheet) in view
	}

	// Margin beside the passage on wide screens, bottom sheet otherwise. Only moves the panel:
	// rebuilding it would throw away the textarea (and whatever was typed in it).
	function placePanel(t) {
		if (wideLayout()) {
			panel.className = 'wf-margin';
			html.classList.remove('wf-sheet-open');
			var cr = content.getBoundingClientRect();
			var top = t.marks && t.marks.length ? t.marks[0].getBoundingClientRect().top : blocks[t.block].getBoundingClientRect().top;
			var left = cr.right + 24;
			panel.style.top = (top + root.pageYOffset - 8) + 'px';
			panel.style.left = (left + root.pageXOffset) + 'px';
			panel.style.width = Math.min(360, doc.documentElement.clientWidth - left - 16) + 'px';
			panel.style.maxHeight = '';
		} else {
			panel.className = 'wf-sheet';
			panel.style.top = panel.style.left = panel.style.width = '';
			html.classList.add('wf-sheet-open');
			fitSheet();
		}
	}

		// Open the thread for t (an existing thread, or a new anchor with no comments yet).
	function showThread(t, focus) {
		if (isOff()) return;
		closeThread();
		hideSelBtn();
		hideParaBtn();
		openThread = t;
		var a = anchorFor(texts, t.block, t.start, t.end);
		if (!a) return;
		panel.innerHTML = '';
		var close = el('button', { type: 'button', 'class': 'wf-close', 'aria-label': 'Close' }, '×');
		close.addEventListener('click', closeThread);
		panel.appendChild(close);
		panel.appendChild(el('blockquote', { 'class': 'wf-thread-quote' }, a.quote.length > 400 ? a.quote.slice(0, 400) + '…' : a.quote));

		var list = el('div', { 'class': 'wf-thread-comments' });
		var ids = t.ids || [];
		for (var i = 0; i < ids.length; i++) {
			var orig = doc.getElementById('comment-' + ids[i]);
			if (!orig) continue;
			var c = orig.cloneNode(true);
			c.removeAttribute('id');
			c.setAttribute('data-id', ids[i]);
			var q = c.querySelector('.comment-quote');
			if (q) q.parentNode.removeChild(q);
			list.appendChild(c);
		}
		panel.appendChild(list);

		if (cfg.canComment) {
			var f = el('form', { method: 'post', action: '/api/posts/' + cfg.postId + '/comments', 'class': 'wf-thread-form' });
			f.appendChild(hidden('token', cfg.token));
			f.appendChild(hidden('return', cfg.returnPath));
			f.appendChild(hidden('anchor_quote', a.quote));
			f.appendChild(hidden('anchor_prefix', a.prefix));
			f.appendChild(hidden('anchor_suffix', a.suffix));
			f.appendChild(hidden('anchor_block', String(a.block)));
			var ta = el('textarea', { name: 'body', required: 'required', maxlength: '10000', placeholder: ids.length ? 'Reply…' : 'Comment on this passage…' });
			ta.addEventListener('keydown', function (e) {
				if (e.key === 'Enter' && (e.metaKey || e.ctrlKey)) { e.preventDefault(); f.submit(); }
			});
			f.appendChild(ta);
			var row = el('div', { 'class': 'form-row' });
			row.appendChild(el('span', {}, 'Markdown works.'));
			row.appendChild(el('input', { type: 'submit', value: ids.length ? 'Reply' : 'Comment' }));
			f.appendChild(row);
			panel.appendChild(f);
		} else if (!ids.length) {
			return closeThread();
		}

		if (t.marks) for (var m = 0; m < t.marks.length; m++) t.marks[m].classList.add('wf-annot-active');

		panel.hidden = false;
		placePanel(t);
		if (focus && cfg.canComment) {
			var area = panel.querySelector('textarea');
			if (area) area.focus({ preventScroll: true });
		}
	}

	function newOrExisting(a) {
		var key = a.block + ':' + a.start + ':' + a.end;
		return threadByKey(key) || { key: key, block: a.block, start: a.start, end: a.end, ids: [], marks: null };
	}

	// ─── Selection button (desktop) and paragraph button (touch) ─────────────

	function hideSelBtn() { if (selBtn) selBtn.hidden = true; }
	function hideParaBtn() { if (paraBtn) paraBtn.hidden = true; }

	var pendingAnchor = null;

	function onSelectionDone() {
		if (isOff() || !cfg.canComment) return;
		var sel = root.getSelection();
		if (!sel || !sel.rangeCount || sel.isCollapsed) { hideSelBtn(); return; }
		var r = sel.getRangeAt(0);
		if (!content.contains(r.commonAncestorContainer) && r.commonAncestorContainer !== content) { hideSelBtn(); return; }
		var a = anchorFromRange(r);
		if (!a) { hideSelBtn(); return; }
		var rects = r.getClientRects();
		var rect = rects.length ? rects[rects.length - 1] : r.getBoundingClientRect();
		selBtn.hidden = false;
		if (a.error) {
			pendingAnchor = null;
			selBtn.textContent = a.error;
			selBtn.className = 'wf-sel-error';
		} else {
			pendingAnchor = a;
			selBtn.textContent = '💬 Comment';
			selBtn.className = '';
		}
		// Phones: below the selection and its drag handles, away from the phone's own menu (above).
		selBtn.style.top = (rect.bottom + root.pageYOffset + (touch ? 30 : 6)) + 'px';
		selBtn.style.left = Math.max(4, Math.min(rect.right + root.pageXOffset - 40, doc.documentElement.clientWidth - selBtn.offsetWidth - 8)) + 'px';
	}

	function showParaBtn(bi) {
		var b = blocks[bi], r = b.getBoundingClientRect();
		paraBtn.hidden = false;
		paraBtn.setAttribute('data-block', bi);
		var x = Math.min(r.right + 4, doc.documentElement.clientWidth - paraBtn.offsetWidth - 4);
		paraBtn.style.top = (r.top + root.pageYOffset) + 'px';
		paraBtn.style.left = (x + root.pageXOffset) + 'px';
	}

	function wholeBlockAnchor(bi) {
		var t = texts[bi];
		var end = t.length;
		if (end > MAX_QUOTE) {
			end = t.lastIndexOf(' ', MAX_QUOTE);
			if (end < MAX_QUOTE / 2) end = MAX_QUOTE;
		}
		return anchorFor(texts, bi, 0, end);
	}

	// ─── Bottom list, toggle, keyboard ───────────────────────────────────────

	function flash(t) {
		for (var i = 0; i < t.marks.length; i++) {
			var m = t.marks[i];
			m.classList.remove('wf-flash');
			void m.offsetWidth; // restart the animation
			m.classList.add('wf-flash');
		}
		setTimeout(function () {
			for (var i = 0; i < t.marks.length; i++) t.marks[i].classList.remove('wf-flash');
		}, 1600);
	}

	function goToPassage(id) {
		var t = threadOf[id];
		if (!t || !t.marks.length) return false;
		t.marks[0].scrollIntoView({ block: 'center', behavior: 'smooth' });
		flash(t);
		return true;
	}

	function setOff(off) {
		if (off) {
			html.classList.add(OFF_CLASS);
			closeThread();
			hideSelBtn();
			hideParaBtn();
		} else {
			html.classList.remove(OFF_CLASS);
			anchorComments();
		}
		try {
			if (off) root.localStorage.setItem(STORE_KEY, 'off');
			else root.localStorage.removeItem(STORE_KEY);
		} catch (e) { /* private mode: just this page */ }
		updateToggle();
	}

	function updateToggle() {
		var btn = doc.getElementById('wf-comments-toggle');
		if (!btn) return;
		var off = isOff();
		btn.setAttribute('aria-pressed', off ? 'false' : 'true');
		var label = (off ? 'Show comments' : 'Hide comments') + (touch ? '' : ' (c)');
		btn.setAttribute('title', label);
		btn.setAttribute('aria-label', label);
	}

	function typing(e) {
		var t = e.target;
		return t && (t.isContentEditable || /^(INPUT|TEXTAREA|SELECT)$/.test(t.nodeName));
	}

	function init() {
		content = doc.querySelector('#post-body .e-content');
		comments = doc.getElementById('comments');
		if (!content || !comments) return;
		cfg = {
			postId: comments.getAttribute('data-post'),
			canComment: comments.hasAttribute('data-can-comment'),
			token: comments.getAttribute('data-token') || '',
			returnPath: comments.getAttribute('data-return') || root.location.pathname
		};
		touch = !!(root.matchMedia && root.matchMedia('(hover: none) and (pointer: coarse)').matches);
		blocks = findBlocks();
		texts = blocks.map(function (b) { return indexBlock(b).text; });

		panel = el('aside', { id: 'wf-thread', 'data-wf-ui': '', role: 'dialog', 'aria-label': 'Comments on this passage' });
		panel.hidden = true;
		selBtn = el('button', { id: 'wf-sel-btn', type: 'button', 'data-wf-ui': '' });
		selBtn.hidden = true;
		paraBtn = el('button', { id: 'wf-para-btn', type: 'button', 'data-wf-ui': '', 'aria-label': 'Comment on this paragraph', title: 'Comment on this paragraph' }, '💬');
		paraBtn.hidden = true;
		doc.body.appendChild(panel);
		doc.body.appendChild(selBtn);
		doc.body.appendChild(paraBtn);

		if (!isOff()) anchorComments();
		updateToggle();

		var toggle = doc.getElementById('wf-comments-toggle');
		if (toggle) toggle.addEventListener('click', function () { setOff(!isOff()); });

		doc.addEventListener('keydown', function (e) {
			if (e.key === 'Escape') { closeThread(); hideSelBtn(); return; }
			if ((e.key === 'c' || e.key === 'C') && !e.ctrlKey && !e.metaKey && !e.altKey && !typing(e)) {
				setOff(!isOff());
			}
		});

		// Keep the selection when pressing the button.
		selBtn.addEventListener('mousedown', function (e) { e.preventDefault(); });
		function useSelection() {
			if (!pendingAnchor) { hideSelBtn(); return; }
			var t = newOrExisting(pendingAnchor);
			pendingAnchor = null;
			var sel = root.getSelection();
			if (sel) sel.removeAllRanges();
			hideSelBtn();
			hideParaBtn();
			showThread(t, true);
		}
		selBtn.addEventListener('click', useSelection);
		// Phones: a tap would clear the selection before "click", so act on the touch itself.
		selBtn.addEventListener('touchstart', function (e) { e.preventDefault(); }, { passive: false });
		selBtn.addEventListener('touchend', function (e) { e.preventDefault(); useSelection(); });
		paraBtn.addEventListener('click', function () {
			var a = wholeBlockAnchor(parseInt(paraBtn.getAttribute('data-block'), 10));
			if (a) showThread(newOrExisting(a), true);
		});

		if (touch) {
			// Phones: show the Comment button once the selection has stopped changing.
			var selTimer = null;
			doc.addEventListener('selectionchange', function () {
				clearTimeout(selTimer);
				var sel = root.getSelection();
				if (!sel || sel.isCollapsed) {
					// Hide a little later, so a tap on the button still finds it.
					selTimer = setTimeout(function () {
						var s2 = root.getSelection();
						if (!s2 || s2.isCollapsed) { hideSelBtn(); pendingAnchor = null; }
					}, 400);
					return;
				}
				selTimer = setTimeout(function () { hideParaBtn(); onSelectionDone(); }, 350);
			});
		}

		if (!touch) {
			doc.addEventListener('mouseup', function (e) {
				if (panel.contains(e.target) || e.target === selBtn) return;
				setTimeout(onSelectionDone, 0);
			});
			doc.addEventListener('keyup', function (e) {
				if (e.shiftKey && !typing(e)) onSelectionDone();
			});
		}

		doc.addEventListener('click', function (e) {
			if (isOff()) return;
			var t = e.target;
			if (panel.contains(t) || t === selBtn || t === paraBtn) return;
			var mark = t.closest && t.closest('mark.wf-annot');
			if (mark && content.contains(mark)) {
				var sel = root.getSelection();
				if (sel && !sel.isCollapsed && !touch) return; // selecting, not clicking
				var th = threadByKey(mark.getAttribute('data-thread'));
				if (th) { e.preventDefault(); showThread(th, false); }
				return;
			}
			if (touch && cfg.canComment && content.contains(t) && !(t.closest && t.closest('a'))) {
				var bi = blockOf(t);
				if (bi >= 0) { closeThread(); showParaBtn(bi); return; }
			}
			hideParaBtn();
			if (!panel.hidden && !(t.closest && t.closest('#comments'))) closeThread();
		});

		// "On: …" links in the list under the post.
		var links = comments.querySelectorAll('.comment[data-quote] .comment-quote a');
		for (var i = 0; i < links.length; i++) {
			links[i].addEventListener('click', function (e) {
				var c = e.currentTarget.closest('.comment');
				var id = c && c.id.replace('comment-', '');
				e.preventDefault();
				goToPassage(id);
			});
		}

		// Phones fire resize when the keyboard opens. Rebuilding the panel here used to replace the
		// focused textarea, which closed the keyboard again straight away; just move it instead.
		root.addEventListener('resize', function () {
			if (openThread && !panel.hidden) placePanel(openThread);
		});

		// Keep the bottom sheet above the on-screen keyboard while typing (see fitSheet).
		if (root.visualViewport) {
			root.visualViewport.addEventListener('resize', fitSheet);
			root.visualViewport.addEventListener('scroll', fitSheet);
		}
		root.addEventListener('scroll', fitSheet, { passive: true });
		panel.addEventListener('focusin', function () { setTimeout(fitSheet, 300); }); // keyboard up by then
		panel.addEventListener('focusout', function () { setTimeout(fitSheet, 0); });

		// Back from posting a passage comment (…#passage-comment-N; older links …#comment-N): scroll to
		// the passage and flash it. Wide screens also open its thread in the margin; phones don't, the
		// sheet would cover the passage you've just commented on.
		var m = /^#(passage-)?comment-(\d+)$/.exec(root.location.hash);
		if (m && threadOf[m[2]] && !isOff()) {
			var th = threadOf[m[2]];
			th.marks[0].scrollIntoView({ block: 'center' });
			if (wideLayout()) showThread(th, false);
			flash(th);
			if (m[1] && root.history && root.history.replaceState) {
				// Drop the fragment so a reload doesn't do this again.
				root.history.replaceState(null, '', root.location.pathname + root.location.search);
			}
		}

		api._state = function () { return { blocks: blocks, texts: texts, threads: threads, panel: panel, selBtn: selBtn, paraBtn: paraBtn }; };
		api.anchorFromRange = anchorFromRange;
		api.showThread = showThread;
		api.setOff = setOff;
	}

	if (doc.readyState === 'loading') doc.addEventListener('DOMContentLoaded', init);
	else init();
})(typeof window !== 'undefined' ? window : null);
