// Tests for static/js/inline-comments.js: finding passages again after a post is edited.
//
// Run with Node 20+ and jsdom (not part of the build; the image doesn't include this directory):
//   npm install --prefix /tmp/wfjs jsdom
//   NODE_PATH=/tmp/wfjs/node_modules node --test jstest/
'use strict';

const test = require('node:test');
const assert = require('node:assert');
const fs = require('fs');
const path = require('path');
const { JSDOM } = require('jsdom');

const SRC = fs.readFileSync(path.join(__dirname, '..', 'static', 'js', 'inline-comments.js'), 'utf8');
const pure = require('../static/js/inline-comments.js');

// Post HTML as WriteFreely renders it (soft line breaks stay as newlines in the HTML).
const ORIGINAL = `<h2 id="the-harbour">The harbour</h2>
<p>At night the lighthouse was <em>dark</em>, and the sea was calm.
The keeper slept by the stove.</p>
<p>In the morning the sea was rough. Boats stayed in. By noon the sea was calm again.</p>
<ul><li>rope</li><li>lantern <a href="/oil">oil</a></li></ul>
<blockquote><p>Last line<br>after a break.</p></blockquote>`;

// The author's later edit: a new first paragraph (which repeats a phrase and shifts every paragraph
// down one), a word added before a passage, a sentence deleted, a typo-level edit inside a passage,
// and a sentence rewritten.
const EDITED = `<p>A new opening. Everyone agreed the sea was calm that week.</p>
<h2 id="the-harbour">The harbour</h2>
<p>At night the old lighthouse was <em>dark</em>, and the sea was calm.</p>
<p>In the morning, the sea was rough. Boats were kept in the harbour. By noon the sea was calm again.</p>
<ul><li>rope</li><li>lantern <a href="/oil">oil</a></li></ul>
<blockquote><p>Last line<br>after a break.</p></blockquote>`;

async function page(postHTML, comments, opts) {
	opts = opts || {};
	const list = comments.map((c, i) => {
		const attrs = c.anchor
			? ` data-quote="${esc(c.anchor.quote)}" data-prefix="${esc(c.anchor.prefix)}" data-suffix="${esc(c.anchor.suffix)}" data-block="${c.anchor.block}"`
			: '';
		const quote = c.anchor ? `<div class="comment-quote">On: <a href="#comment-${i + 1}">“${esc(c.anchor.quote)}”</a><span class="annot-orphan" hidden> · on text that’s since changed</span></div>` : '';
		return `<div class="comment" id="comment-${i + 1}"${attrs}>${quote}<div class="comment-meta"><strong>reader</strong></div><div class="comment-body"><p>${esc(c.body || 'c' + (i + 1))}</p></div></div>`;
	}).join('\n');
	const dom = new JSDOM(`<!DOCTYPE html><html class="wf-js${opts.off ? ' wf-comments-off' : ''}"><head></head><body>
<article id="post-body"><h2 id="title">Title</h2><div class="e-content">${postHTML}</div></article>
<button type="button" id="wf-comments-toggle" aria-pressed="true"></button>
<section id="comments" data-post="abc123" data-can-comment data-token="tok" data-return="/blog/post">${list}</section>
</body></html>`, { url: 'http://wf.test/blog/post' + (opts.hash || ''), runScripts: 'outside-only', pretendToBeVisual: true });
	if (opts.off) dom.window.localStorage.setItem('wf-comments', 'off');
	if (opts.viewport) dom.window.visualViewport = opts.viewport(dom.window);
	dom.window.Element.prototype.scrollIntoView = function () {};
	dom.window.eval(SRC);
	if (dom.window.document.readyState === 'loading') {
		await new Promise(resolve => dom.window.document.addEventListener('DOMContentLoaded', resolve));
	}
	return dom;
}

function esc(s) {
	return String(s).replace(/&/g, '&amp;').replace(/"/g, '&quot;').replace(/</g, '&lt;');
}

// Anchor for the n-th (0-based) occurrence of quote in the page, made the way a selection is.
function select(dom, quote, n) {
	const w = dom.window, api = w.WFInlineComments, st = api._state();
	let seen = 0;
	for (let b = 0; b < st.texts.length; b++) {
		for (let i = st.texts[b].indexOf(quote); i >= 0; i = st.texts[b].indexOf(quote, i + 1)) {
			if (seen++ === (n || 0)) return api.anchorFor(st.texts, b, i, i + quote.length);
		}
	}
	throw new Error('not in page: ' + quote);
}

function marksText(dom, key) {
	return Array.from(dom.window.document.querySelectorAll(`mark.wf-annot[data-thread="${key}"]`))
		.map(m => m.textContent).join('');
}

function threadFor(dom, commentId) {
	const st = dom.window.WFInlineComments._state();
	return st.threads.find(t => t.ids.includes(String(commentId)));
}

function blockText(dom, t) {
	return dom.window.WFInlineComments._state().texts[t.block];
}

test('normalize matches the server (annotNormalize)', async () => {
	assert.strictEqual(pure.normalize('  a \n\t b c  '), 'a b c ');
	assert.strictEqual(pure.normalize(''), '');
});

test('a selection across emphasis, a link and a line break becomes one anchor', async () => {
	const dom = await page(ORIGINAL, []);
	const doc = dom.window.document, api = dom.window.WFInlineComments;
	const p = doc.querySelectorAll('.e-content p')[0];
	// From inside "lighthouse" to inside the <em>.
	const r = doc.createRange();
	r.setStart(p.firstChild, p.firstChild.nodeValue.indexOf('lighthouse'));
	r.setEnd(p.querySelector('em').firstChild, 4);
	const a = api.anchorFromRange(r);
	assert.strictEqual(a.quote, 'lighthouse was dark');
	assert.strictEqual(a.prefix, 'At night the ');
	assert.strictEqual(a.suffix, ', and the sea was calm. The keep');
	assert.strictEqual(a.block, 1);

	// A soft line break in the HTML is one space; <br> counts as a space.
	const bq = doc.querySelector('blockquote p');
	const r2 = doc.createRange();
	r2.selectNodeContents(bq);
	assert.strictEqual(api.anchorFromRange(r2).quote, 'Last line after a break.');

	// Across two paragraphs: refused with a hint.
	const r3 = doc.createRange();
	r3.setStart(p.firstChild, 3);
	r3.setEnd(doc.querySelectorAll('.e-content p')[1].firstChild, 5);
	assert.match(api.anchorFromRange(r3).error, /one paragraph/);

	// Triple-click style: ends at the start of the next paragraph, so it's just the first one.
	const r4 = doc.createRange();
	r4.setStart(p.firstChild, 0);
	r4.setEnd(doc.querySelectorAll('.e-content p')[1].firstChild, 0);
	assert.strictEqual(api.anchorFromRange(r4).quote, 'At night the lighthouse was dark, and the sea was calm. The keeper slept by the stove.');

	// Outside the post body (the title): nothing.
	const r5 = doc.createRange();
	r5.selectNodeContents(doc.getElementById('title'));
	assert.strictEqual(api.anchorFromRange(r5), null);
});

test('unchanged post: passages are highlighted, text and whole-post comments untouched', async () => {
	const orig = await page(ORIGINAL, []);
	const anchors = {
		em: select(orig, 'lighthouse was dark, and the sea'),
		link: select(orig, 'lantern oil'),
	};
	const before = orig.window.document.querySelector('.e-content').textContent;
	const dom = await page(ORIGINAL, [{ anchor: anchors.em }, { anchor: anchors.em }, { body: 'whole post' }, { anchor: anchors.link }]);
	const doc = dom.window.document;
	assert.strictEqual(doc.querySelector('.e-content').textContent, before, 'post text unchanged');

	const t = threadFor(dom, 1);
	assert.deepStrictEqual([...t.ids], ['1', '2'], 'same passage: one thread');
	assert.ok(t.marks.length >= 3, 'a mark per piece across <em>');
	assert.strictEqual(marksText(dom, t.key), 'lighthouse was dark, and the sea');
	assert.strictEqual(t.marks[t.marks.length - 1].getAttribute('data-count'), '2');
	assert.ok(doc.querySelector('.e-content em mark.wf-annot'), 'the <em> piece is wrapped inside the <em>');

	const tl = threadFor(dom, 4);
	assert.strictEqual(marksText(dom, tl.key), 'lantern oil');
	assert.ok(doc.querySelector('.e-content a mark.wf-annot'), 'link text wrapped inside the link');
	assert.ok(doc.querySelector('.e-content a[href="/oil"]'), 'link kept');

	assert.strictEqual(threadFor(dom, 3), undefined, 'whole-post comment has no thread');
	assert.strictEqual(doc.querySelectorAll('.annot-orphaned').length, 0);
});

test('edited post: re-anchoring after edits before, inside and around passages', async () => {
	const orig = await page(ORIGINAL, []);
	const a = {
		editBefore: select(orig, 'lighthouse was dark, and the sea'),  // a word added before it
		repeated: select(orig, 'the sea was calm', 1),                  // 2nd of 2 (3 after the edit)
		repeatedFirst: select(orig, 'the sea was calm', 0),
		deleted: select(orig, 'The keeper slept by the stove.'),
		smallEdit: select(orig, 'In the morning the sea was rough.'),   // a comma added inside
		rewritten: select(orig, 'Boats stayed in.'),
		list: select(orig, 'lantern oil'),
		br: select(orig, 'Last line after a break.'),
	};
	const names = Object.keys(a);
	const dom = await page(EDITED, names.map(n => ({ anchor: a[n], body: n })));
	const doc = dom.window.document;
	const id = n => names.indexOf(n) + 1;
	const found = n => threadFor(dom, id(n));

	// An edit before the passage (new paragraph, a word inserted earlier in the sentence).
	assert.strictEqual(marksText(dom, found('editBefore').key), 'lighthouse was dark, and the sea');
	assert.strictEqual(found('editBefore').block, a.editBefore.block + 1);

	// Repeated phrase: still the occurrence in "By noon …", not the new one in the first paragraph.
	assert.match(blockText(dom, found('repeated')), /^In the morning/);
	assert.ok(blockText(dom, found('repeated')).slice(found('repeated').start - 8).startsWith('By noon '));
	assert.match(blockText(dom, found('repeatedFirst')), /^At night/);

	// An edit inside the passage: a small change still finds it (and highlights the new text) …
	const se = found('smallEdit');
	assert.ok(se, 'small edit re-anchored');
	assert.strictEqual(marksText(dom, se.key), 'In the morning, the sea was rough.');
	// … a rewrite doesn't.
	assert.strictEqual(found('rewritten'), undefined);

	// Passage deleted: orphaned, kept in the list with its original quote and the note shown.
	assert.strictEqual(found('deleted'), undefined);
	for (const n of ['deleted', 'rewritten']) {
		const el = doc.getElementById('comment-' + id(n));
		assert.ok(el.classList.contains('annot-orphaned'), n + ' marked');
		assert.strictEqual(el.querySelector('.annot-orphan').hidden, false);
		assert.match(el.querySelector('.comment-quote').textContent, new RegExp(a[n].quote.replace('.', '\\.')));
	}
	for (const n of ['editBefore', 'repeated', 'smallEdit', 'list', 'br']) {
		assert.strictEqual(doc.getElementById('comment-' + id(n)).querySelector('.annot-orphan').hidden, true, n + ' not marked');
	}
	assert.strictEqual(marksText(dom, found('list').key), 'lantern oil');
	assert.strictEqual(marksText(dom, found('br').key), 'Last lineafter a break.'); // <br> itself isn't wrapped
});

test('overlapping passages nest and keep the text', async () => {
	const orig = await page(ORIGINAL, []);
	const x = select(orig, 'the lighthouse was dark');
	const y = select(orig, 'was dark, and the sea');
	const dom = await page(ORIGINAL, [{ anchor: x }, { anchor: y }]);
	assert.strictEqual(marksText(dom, threadFor(dom, 1).key), 'the lighthouse was dark');
	assert.strictEqual(marksText(dom, threadFor(dom, 2).key), 'was dark, and the sea');
	assert.ok(dom.window.document.querySelector('mark.wf-annot mark.wf-annot'), 'nested marks');
	assert.strictEqual(dom.window.document.querySelector('.e-content').textContent, orig.window.document.querySelector('.e-content').textContent);
});

test('thread panel: the quote, the comments and a reply form carrying the anchor', async () => {
	const orig = await page(ORIGINAL, []);
	const a = select(orig, 'the sea was rough');
	const dom = await page(ORIGINAL, [{ anchor: a, body: 'first' }, { anchor: a, body: 'second' }]);
	const api = dom.window.WFInlineComments, st = api._state();
	api.showThread(threadFor(dom, 1), false);
	const panel = st.panel;
	assert.strictEqual(panel.hidden, false);
	assert.strictEqual(panel.querySelector('.wf-thread-quote').textContent, 'the sea was rough');
	assert.deepStrictEqual(Array.from(panel.querySelectorAll('.comment-body')).map(e => e.textContent), ['first', 'second']);
	assert.strictEqual(panel.querySelectorAll('[id^="comment-"]').length, 0, 'no duplicate ids');
	assert.strictEqual(panel.querySelector('.comment-quote'), null);
	const f = panel.querySelector('form');
	assert.strictEqual(f.getAttribute('action'), '/api/posts/abc123/comments');
	const v = n => f.querySelector(`[name="${n}"]`).value;
	assert.strictEqual(v('anchor_quote'), 'the sea was rough');
	assert.strictEqual(v('anchor_prefix'), 'In the morning ');
	assert.strictEqual(v('anchor_suffix'), '. Boats stayed in. By noon the s');
	assert.strictEqual(v('anchor_block'), '2');
	assert.strictEqual(v('token'), 'tok');
	assert.strictEqual(v('return'), '/blog/post');
	assert.strictEqual(f.querySelector('input[type=submit]').value, 'Reply');
});

test('resize (a phone keyboard opening) keeps the focused textarea and what was typed', async () => {
	const orig = await page(ORIGINAL, []);
	const a = select(orig, 'the sea was rough');
	const dom = await page(ORIGINAL, [{ anchor: a, body: 'first' }]);
	const w = dom.window, api = w.WFInlineComments, st = api._state();
	api.showThread(threadFor(dom, 1), true);
	const ta = st.panel.querySelector('textarea');
	ta.value = 'half a thought';
	w.dispatchEvent(new w.Event('resize'));
	assert.strictEqual(st.panel.querySelector('textarea'), ta, 'same textarea, not a rebuilt one');
	assert.strictEqual(ta.value, 'half a thought');
	assert.strictEqual(st.panel.hidden, false);
});

test('back from posting a passage comment: no jump to the list, no sheet on phones, passage flashed', async () => {
	const orig = await page(ORIGINAL, []);
	const a = select(orig, 'the sea was rough');
	const dom = await page(ORIGINAL, [{ anchor: a }], { hash: '#passage-comment-1' });
	const w = dom.window, st = w.WFInlineComments._state();
	assert.strictEqual(w.document.getElementById('passage-comment-1'), null, 'no element for the browser to jump to');
	assert.strictEqual(st.panel.hidden, true, 'no sheet over the passage');
	assert.ok(w.document.querySelector('mark.wf-annot.wf-flash'), 'passage flashed');
	assert.strictEqual(w.location.hash, '', 'fragment dropped');
});

test('the sheet goes above the on-screen keyboard only while typing in it', async () => {
	const orig = await page(ORIGINAL, []);
	const a = select(orig, 'the sea was rough');
	let vv;
	const dom = await page(ORIGINAL, [{ anchor: a }], {
		viewport: (w) => {
			vv = new w.EventTarget();
			vv.height = w.innerHeight - 300; // 300px of the screen covered (keyboard, or toolbars)
			vv.offsetTop = 0;
			vv.pageTop = 1000;
			vv.scale = 1;
			return vv;
		},
	});
	const w = dom.window, api = w.WFInlineComments, st = api._state();
	api.showThread(threadFor(dom, 1), false);
	// Not typing: left to the stylesheet (fixed to the bottom of the screen), whatever the viewport says.
	assert.strictEqual(st.panel.className, 'wf-sheet');
	assert.strictEqual(st.panel.style.top, '');
	// Typing with the keyboard up: placed in page coordinates at the bottom of the visible area.
	const ta = st.panel.querySelector('textarea');
	ta.focus();
	vv.dispatchEvent(new w.Event('resize'));
	assert.strictEqual(st.panel.className, 'wf-sheet wf-sheet-kb');
	assert.strictEqual(st.panel.style.top, (1000 + vv.height - st.panel.offsetHeight) + 'px');
	assert.strictEqual(st.panel.style.maxHeight, Math.floor(vv.height * 0.85) + 'px');
	// Pinch-zoomed: leave it alone.
	vv.scale = 2;
	vv.dispatchEvent(new w.Event('scroll'));
	assert.strictEqual(st.panel.className, 'wf-sheet');
	vv.scale = 1;
	// Keyboard down again: back to the stylesheet.
	vv.height = w.innerHeight;
	vv.dispatchEvent(new w.Event('resize'));
	assert.strictEqual(st.panel.className, 'wf-sheet');
	assert.strictEqual(st.panel.style.top, '');
	assert.strictEqual(st.panel.style.maxHeight, '');
});

test('clean reading: off hides and skips highlights, remembered per browser', async () => {
	const orig = await page(ORIGINAL, []);
	const a = select(orig, 'the sea was rough');

	const dom = await page(ORIGINAL, [{ anchor: a }]);
	const w = dom.window, doc = w.document;
	assert.strictEqual(doc.querySelectorAll('mark.wf-annot').length, 1);
	doc.getElementById('wf-comments-toggle').click();
	assert.ok(doc.documentElement.classList.contains('wf-comments-off'));
	assert.strictEqual(w.localStorage.getItem('wf-comments'), 'off');
	assert.strictEqual(doc.getElementById('wf-comments-toggle').getAttribute('aria-pressed'), 'false');
	// The c key toggles back (not while typing).
	doc.dispatchEvent(new w.KeyboardEvent('keydown', { key: 'c', bubbles: true }));
	assert.ok(!doc.documentElement.classList.contains('wf-comments-off'));
	assert.strictEqual(w.localStorage.getItem('wf-comments'), null);

	// Page loaded with comments off (the <head> script set the class): no highlights at all …
	const off = await page(ORIGINAL, [{ anchor: a }], { off: true });
	assert.strictEqual(off.window.document.querySelectorAll('mark.wf-annot').length, 0);
	// … until they're switched on.
	off.window.WFInlineComments.setOff(false);
	assert.strictEqual(off.window.document.querySelectorAll('mark.wf-annot').length, 1);
});

test('locate: context picks between repeats; short quotes need an exact match', async () => {
	const texts = ['the cat sat. the cat ran.', 'and then the cat sat again'];
	assert.deepStrictEqual(pure.locate(texts, { quote: 'the cat', prefix: 'sat. ', suffix: ' ran', block: 0 }),
		{ block: 0, start: 13, end: 20, how: 'exact' });
	assert.strictEqual(pure.locate(texts, { quote: 'the cat', prefix: 'and then ', suffix: ' sat', block: 0 }).block, 1);
	assert.strictEqual(pure.locate(texts, { quote: 'the dog', prefix: '', suffix: '', block: 0 }), null);
	assert.strictEqual(pure.locate(['x'], { quote: '', block: 0 }), null);
	const r = pure.approxSearch('xx the quick brwn fox yy', 'the quick brown fox', 2);
	assert.deepStrictEqual([r.start, r.end, r.dist], [3, 21, 1]);
});
