/* Feed Riffle — a tiny Zotero plugin (bootstrapped, Zotero 7+).
 *
 * Tools → Riffle Feeds deals your unread feed items out one card at a time.
 * Left arrow discards, right arrow opens a fuzzy collection picker (preloaded
 * with the last one you used, so Enter alone files it), Tab from there adds
 * tags, Tab again a note. The point is to make a 2000-item backlog something
 * you can hold down an arrow key through.
 *
 * No storage of its own beyond two prefs: "discarded" is Zotero's own
 * per-item read flag, so the unread counts in the collections pane track what
 * you do here, and Zotero's existing feed cleanup eventually reaps the items.
 *
 * No build step: plain bootstrapped plugin. Zip the folder — see README.md.
 */

const LAST_PREF = "feedRiffle.lastCollection"; // collection id Enter defaults to
const STATE_PREF = "feedRiffle.state";         // window geometry
const SIZE_PREF = "feedRiffle.fontScale";      // your own +/- adjustment
const RECENT_PREF = "feedRiffle.recentCollections"; // most recently filed into
const DECK_PREF = "feedRiffle.lastDeck";       // collection id last riffled
const STATS_PREF = "feedRiffle.summary";       // false: the finish summary stays off
const RT_PREF = "feedRiffle.readingTime";      // unset: ask once; then true or false
const PAGES_PREF = "feedRiffle.pagesFirst";    // a collection deck opens on pages, not text
const GROUPS_PREF = "feedRiffle.groups";       // our own folders for feeds, which Zotero has none of
const REREAD_PREF = "feedRiffle.rereadFeeds"; // feeds always read from the feed itself
const SPACE_PREF = "feedRiffle.spaceOpens";    // Space in Zotero's items list deals from the item
const DEEP_PREF = "feedRiffle.subcollections"; // unset: follow Zotero's own View setting
const RECENT_MAX = 9; // as many as there are number keys
const BASE_PX = 15;   // reading size at scale 1, before Zotero's own setting
// The text column, and the card's side padding, in rem. The stylesheet and the
// window sizer both read these: a window wider than the column it holds is
// dead space, which is exactly what a hardcoded default width produced.
const MEASURE_REM = 34;
const CARD_PAD_REM = 2.2;
// One fixed default, so the window is the same shape every time it opens. Wide
// enough for the column plus the card's padding and a scrollbar at the default
// font size; turn the font up and the column narrows inside this frame rather
// than the furniture moving. Nothing here depends on the item being shown.
const WIN_W = 640;
const WIN_H = 760;
// A collection deck answers to more keys and can show a page, so its window
// starts wider: the hint bar is what sets the floor, and it is measured rather
// than guessed — every key on one line at the reading size. The column of text
// stays the same measure inside it, centred.
const COLL_W = 1020;
const OLD_COLL_W = [810, 930, 960];  // defaults from before the bar grew
const COLL_H = 860;
const SIZE_MIN = 0.7, SIZE_MAX = 2.4, SIZE_STEP = 0.08;
const CHUNK = 10;   // cards a shifted arrow covers on a collection deck
const AHEAD = 25;   // items hydrated ahead of the cursor
const BEHIND = 50;  // and kept behind it, so undo does not have to refetch
// A formula longer than this is not a formula: a delimiter was mis-detected and
// the run has swallowed prose. Setting a paragraph as one equation reads far
// worse than leaving it as the text it is. A bare \begin{...}...\end{...} block
// can legitimately be longer (multi-line alignments), but still needs a ceiling
// so a malformed multi-page environment cannot choke KaTeX.
const MATH_CAP = 400;
const ENV_MATH_CAP = 4000;
const KATEX_CACHE_MAX = 256; // bounded LRU for rendered formula HTML
// Normal abstracts carry a handful of formulas and render synchronously with no
// flicker. Long math blog posts or notes can carry hundreds; past this threshold
// the rest are time-sliced across animation frames so the window stays live.
const MATH_SYNC_CAP = 25;
const MATH_FRAME_MS = 10;
// Full-file RAM fallback for pdf.js when ranged reads fail or draw blank. Past
// this size reading the whole PDF into memory risks OOMing Zotero.
const WHOLE_PDF_CAP = 40 * 1024 * 1024;
const PREVIEW_DEBOUNCE_MS = 100; // debounce rapid card flipping in Pages mode
const PREVIEW_RAPID_MS = 180;    // two cards closer than this count as rapid
const UNDO_CAP = 150;            // bound retained closures in undoStack
const REFRESH_CONCURRENCY = 4;   // feeds refreshed in parallel on R
const SAVE_CHUNK = 25;           // items per DB transaction on bulk reread
const DEBOUNCE_ROWS = 400;       // dropdown size above which input debounces
const DEBOUNCE_MS = 60;
const DROP_CAP = 60; // rows drawn in a picker dropdown
// Esc stops riffling with cards still in the deck, so the card the keys would
// act on is real — and out of sight behind the summary. Only the keys that
// screen itself offers get through; the arrows are handled before this and put
// you back on the card.
const END_KEYS = new Set(["Escape", "Enter", "ArrowUp", "ArrowDown", " ",
	"u", "n", "R", "+", "=", "-", "_", "0", "?", "/"]);

let menuID = null;
let feedMenuID = null;
let win = null;        // the one riffle window
let abortPreview = null; // cancels any in-flight pdf.js preview task

let ids = [];          // unread feed item ids, newest first
let cursor = 0;        // index into ids of the card on screen
let startAt = null;    // itemID the next deal should open on, rather than the top
let total = 0;         // ids.length when the window opened, for the counter
const cache = new Map(); // itemID → Zotero.Item, filled a window at a time
let colls = [];        // [{ id, path, _norm }] every collection you can file into
let collRows = [];     // the same, with counts, for the picker on a collection deck
let allTags = [];      // every tag name in the library, for the tag picker
let tagPool = [];      // [{ name, _norm }] pre-normalized once per reload
let undoStack = [];    // {id, revert} — revert absent for a discard or a skip
let deckTitles = null; // itemID → title for the whole deck, read on the first g
let scopeLib = null;   // feed libraryID to riffle, or null for every feed
let scopeColl = null;  // collection id to riffle instead, when riffling one
let scopeGroup = null; // a group of feeds dealt as one deck, by name
// Which deck is on screen. Everything around the cards — the window, the
// typography, the panel, undo, the animation — is the same either way; a mode
// is only the handful of places where a feed and a collection differ.
let mode = "feed";     // "feed" or "collection"
// Whether a collection deck reaches into what is filed below it. Starts from
// Zotero's own View setting, so a deck holds what its items list holds, and s
// changes it for this window without touching Zotero's.
let deep = false;
const isFeedMode = () => mode === "feed";
let libKeys = new Map(); // DOI/arXiv key → the { id, colls } already in the library
const RIFFLE_ATTR = "data-feed-riffle"; // marks our window, across installs
let fontScale = 1;     // multiplier on top of Zotero's font size, persisted

const oops = (e) => Zotero.logError(e);

// A gap longer than this was not reading, it was lunch, and counting it would
// turn a ten-minute sitting into an afternoon.
const IDLE_CAP = 5 * 60 * 1000;

// The sitting, not the deck: opening the window resets these, moving on to the
// next feed does not, so the summary covers everything you just did.
const stat = { kept: 0, dropped: 0, skipped: 0, spent: 0, last: 0, began: 0, banked: false, note: null };

function statReset() {
	const now = Date.now();
	Object.assign(stat, { kept: 0, dropped: 0, skipped: 0, spent: 0, last: now, began: now, banked: false, note: null });
}

// Called as each card leaves: the time it was on screen is time spent reading.
function statTick() {
	const now = Date.now();
	if (stat.last) stat.spent += Math.min(now - stat.last, IDLE_CAP);
	stat.last = now;
}

const summaryOn = () => safe(() => Zotero.Prefs.get(STATS_PREF) !== false, true);

// A setting that has never been touched is not false, it is unset — which is
// how "follow Zotero" and "ask me once" stay tellable from "no".
const prefOn = (key, dflt) => safe(() => {
	const v = Zotero.Prefs.get(key);
	return v === undefined ? dflt : !!v;
}, dflt);

// --- Reading Time ----------------------------------------------------------
//
// Reading Time is a separate plugin. If it is installed it publishes an object
// on Zotero, which is withdrawn again when it shuts down — so this looks it up
// at the moment of use rather than caching it: anything held onto could be a
// function whose scope has since been deleted. Not finding it is normal, and
// nothing here changes when it isn't there.
const readingTime = () => safe(() => {
	const api = Zotero.ReadingTime;
	return api && api.apiVersion === 1 && typeof api.addFeedSession === "function" ? api : null;
}, null);

// undefined until asked, then true or false, and never asked again either way.
const rtAnswer = () => safe(() => Zotero.Prefs.get(RT_PREF), undefined);

// One row for the whole sitting, banked as the window closes. Per-item seconds
// would be a fiction: most of a deck is items you discarded, and the ones you
// kept were read before they had somewhere to be filed. The deck's own clock is
// also the honest one — it stops counting after five idle minutes on a card,
// which a clock ticking in the other plugin has no way to know to do.
function bankTime() {
	if (!isFeedMode() || stat.banked || rtAnswer() !== true) return;
	statTick();
	const api = readingTime();
	if (api && api.addFeedSession(Math.round(stat.spent / 1000), stat.began, stat.note)) {
		stat.banked = true;
	}
}

// The clock runs for the sitting, not the deck, so moving from one feed to the
// next carries the tally on. Moving to a deck of the other kind does not: the
// figures are counted in different terms either side of it, and a feed sitting
// has somewhere to be logged that a collection sitting has not — so it is
// banked here, while it is still a feed's, rather than at the window's unload
// where the mode it closes in would have thrown it away.
function endSitting(next) {
	if (mode === next) return;
	bankTime();
	statReset();
}

function safe(fn, fallback) {
	try { return fn(); }
	catch (e) {
		// typeof guard so the pure helpers stay runnable under node (test.js).
		if (typeof Zotero !== "undefined") oops(e);
		return fallback;
	}
}

// --- pure helpers (test.js checks these) -----------------------------------

// Lowercase and fold accents the way Zotero's own filters do.
function norm(s) {
	const f = typeof Zotero !== "undefined" && Zotero.Utilities && Zotero.Utilities.Internal
		&& Zotero.Utilities.Internal.normalizeForSearch;
	return f ? f(s) : s.toLowerCase(); // plain lowercase under node (test.js)
}

const SEP = /[\s\-_/.,:;&()]/;
const SEPS = new RegExp(SEP.source + "+");

// First letter of each word: "rough path theory" -> "rpt".
function initials(name) {
	return name.split(SEPS).filter(Boolean).map((w) => w[0]).join("");
}

// Fuzzy score for one word: every char of `w` must appear in `name` in order.
// Returns null for no match, else a number — LOWER is better. Landing on a word
// boundary is nearly free, so "rp" prefers "Rough Paths" over "Probability";
// jumping into the middle of a word costs more the further it skips. Length
// breaks ties. Lifted from the Tag Fuzzy Search plugin, which ranks tags the
// same way — collection paths behave like tags for this purpose.
// ponytail: greedy leftmost match, not an optimal alignment. Swap in
// Smith-Waterman if a better-aligned match later in the string ever matters.
function wordScore(w, name) {
	let i = 0, first = -1, prev = -1, cost = 0;
	for (let j = 0; j < name.length && i < w.length; j++) {
		if (name[j] !== w[i]) continue;
		if (first < 0) first = j;
		else if (j !== prev + 1) {
			cost += SEP.test(name[j - 1]) ? 1 : 4 + (j - prev - 1);
		}
		prev = j;
		i++;
	}
	if (i < w.length) return null;
	const start = first <= 0 || SEP.test(name[first - 1]) ? 0 : first;
	const sub = start + cost + name.length / 100;
	// Acronyms, which the greedy scan misses whenever an earlier word contains
	// the letter. Scored just below a real prefix match, far above a gappy one.
	return w.length > 1 && initials(name).startsWith(w)
		? Math.min(sub, 0.5 + name.length / 100)
		: sub;
}

// One word of the query, which may be two words run together: "roughstoch" for
// "Stochastic analysis / Rough paths". A plain scan only ever reads left to
// right, so that one fails where "stochrough" succeeds — the word order is the
// only difference. When it fails, try every place the word could have been
// split and score the halves independently, which is order-blind. Only one
// split: two is a spelling of its own, and the halves stay long enough to mean
// something. Charged a point, so a match that needed no splitting stays ahead.
function splitScore(w, name) {
	const whole = wordScore(w, name);
	if (whole !== null) return whole;
	let best = null;
	// Both halves have to land at the start of a word and run without a gap —
	// what two run-together words look like. Anything looser turns every query
	// into a haystack: "paths" alone matched four times as many collections.
	const clean = 1 + name.length / 100;
	for (let i = 3; i <= w.length - 3; i++) {
		const a = wordScore(w.slice(0, i), name);
		if (a === null || a >= clean) continue;
		const b = wordScore(w.slice(i), name);
		if (b === null || b >= clean) continue;
		const sum = a + b + 1;
		if (best === null || sum < best) best = sum;
	}
	return best;
}

// Every word of the query has to match, but in any order, so "paths rough"
// finds "Rough Paths". Costs add, so the tightest overall match wins.
function score(q, name) {
	let sum = 0;
	for (const w of q.split(/\s+/)) {
		if (!w) continue;
		const s = splitScore(w, name);
		if (s === null) return null;
		sum += s;
	}
	return sum;
}

// Rank `items` (objects with a `path` or plain strings) against the query.
// An empty query keeps the given order, which is how the last-used collection
// stays on top until you type. Callers with a large list pass `normKey` pointing
// at a pre-normalized string so typing does not re-normalize every row per keystroke.
function rank(q, items, key = (x) => x, normKey = (x) => norm(key(x))) {
	const nq = norm(q.trim());
	if (!nq) return items.slice(0, DROP_CAP);
	return items
		.map((x) => [score(nq, normKey(x)), x])
		.filter(([s]) => s !== null)
		.sort((a, b) => a[0] - b[0] || key(a[1]).localeCompare(key(b[1])))
		.slice(0, DROP_CAP)
		.map(([, x]) => x);
}

// Small bounded LRU cache backed by Map insertion order. Exported for test.js.
function makeLRU(cap) {
	const map = new Map();
	return {
		get(k) {
			if (!map.has(k)) return undefined;
			const v = map.get(k);
			map.delete(k);
			map.set(k, v);
			return v;
		},
		set(k, v) {
			if (map.has(k)) map.delete(k);
			else if (map.size >= cap) map.delete(map.keys().next().value);
			map.set(k, v);
		},
		clear() { map.clear(); },
		get size() { return map.size; },
	};
}

// Guard the whole-file RAM fallback for pdf.js. Exported for test.js.
const canReadWholePDF = (size) => !(size > WHOLE_PDF_CAP);

// Append to the undo stack while keeping retained revert closures bounded.
// Exported for test.js.
function pushUndo(stack, entry, cap = UNDO_CAP) {
	stack.push(entry);
	if (stack.length > cap) stack.splice(0, stack.length - cap);
	return stack;
}

// Slice a list into fixed-size chunks for batched SQL queries or transactions.
// Exported for test.js.
function chunked(items, size) {
	const out = [];
	for (let i = 0; i < items.length; i += size) out.push(items.slice(i, i + size));
	return out;
}

// Run an async worker over `items` with at most `limit` in flight at once.
// Exported for test.js.
async function runPool(items, limit, fn) {
	if (!items.length) return;
	const cap = Math.max(1, Math.min(limit, items.length));
	let next = 0;
	const worker = async () => {
		while (next < items.length) {
			const i = next++;
			await fn(items[i], i);
		}
	};
	await Promise.all(Array.from({ length: cap }, worker));
}

// Feed metadata comes straight off the wire, so author names still carry the
// source's LaTeX escapes ("Sch\"otz", "Jos\'e"). Zotero renders them as typed;
// on a card you are skimming at speed they are noise.
// ponytail: the accents that actually turn up in a maths feed, not a TeX parser.
const ACCENTS = {
	'"': { a: "ä", e: "ë", i: "ï", o: "ö", u: "ü", y: "ÿ", A: "Ä", E: "Ë", I: "Ï", O: "Ö", U: "Ü" },
	"'": { a: "á", e: "é", i: "í", o: "ó", u: "ú", y: "ý", c: "ć", n: "ń", s: "ś", z: "ź", A: "Á", E: "É", I: "Í", O: "Ó", U: "Ú" },
	"`": { a: "à", e: "è", i: "ì", o: "ò", u: "ù", A: "À", E: "È", I: "Ì", O: "Ò", U: "Ù" },
	"^": { a: "â", e: "ê", i: "î", o: "ô", u: "û", A: "Â", E: "Ê", I: "Î", O: "Ô", U: "Û" },
	"~": { a: "ã", n: "ñ", o: "õ", A: "Ã", N: "Ñ", O: "Õ" },
	"c": { c: "ç", s: "ş", C: "Ç" },
	"v": { c: "č", s: "š", z: "ž", r: "ř", e: "ě", C: "Č", S: "Š", Z: "Ž" },
	"u": { a: "ă", g: "ğ" },
	".": { z: "ż", Z: "Ż" },
	"H": { o: "ő", u: "ű" },
	"k": { a: "ą", e: "ę", A: "Ą", E: "Ę" },
};
const LIGATURES = { ss: "ß", o: "ø", O: "Ø", l: "ł", L: "Ł", ae: "æ", AE: "Æ", aa: "å", AA: "Å" };

// Symbols an author writes into a title with no delimiters around them —
// "{\phi}-divergences", "\alpha-stable", "L^\infty". Deleting a command is the
// right answer for \emph and \textbf, which is what the catch-all in deLatex()
// is for; for these it leaves the word a letter short and says nothing about it.
// The variants map the way KaTeX renders them, so a formula written "$\phi$"
// and one written "\phi" come out as the same character on the card.
const SYMBOLS = {
	alpha: "α", beta: "β", gamma: "γ", delta: "δ", epsilon: "ϵ", varepsilon: "ε",
	zeta: "ζ", eta: "η", theta: "θ", vartheta: "ϑ", iota: "ι", kappa: "κ",
	lambda: "λ", mu: "μ", nu: "ν", xi: "ξ", pi: "π", varpi: "ϖ", rho: "ρ",
	varrho: "ϱ", sigma: "σ", varsigma: "ς", tau: "τ", upsilon: "υ", phi: "ϕ",
	varphi: "φ", chi: "χ", psi: "ψ", omega: "ω",
	Gamma: "Γ", Delta: "Δ", Theta: "Θ", Lambda: "Λ", Xi: "Ξ", Pi: "Π",
	Sigma: "Σ", Upsilon: "Υ", Phi: "Φ", Psi: "Ψ", Omega: "Ω",
	infty: "∞", times: "×", cdot: "·", pm: "±", mp: "∓", leq: "≤", le: "≤",
	geq: "≥", ge: "≥", neq: "≠", ne: "≠", approx: "≈", sim: "∼", equiv: "≡",
	to: "→", rightarrow: "→", leftarrow: "←", mapsto: "↦", partial: "∂",
	nabla: "∇", in: "∈", notin: "∉", subset: "⊂", subseteq: "⊆", cup: "∪",
	cap: "∩", setminus: "∖", ell: "ℓ", hbar: "ℏ", dots: "…", ldots: "…",
	cdots: "⋯", circ: "∘", oplus: "⊕", otimes: "⊗", perp: "⊥", angle: "∠",
	sqrt: "√", sum: "∑", prod: "∏", int: "∫", forall: "∀", exists: "∃",
};

// Deliberately does not trim: this also cleans the plain-text runs between two
// bits of math, where the leading space of " elements." is load-bearing.
// Callers that want a tidy standalone string trim it themselves.
function deLatex(s) {
	let t = s || "";
	if (!t) return "";
	// A TeX tie is a space, and it shows up in runs carrying no other markup —
	// so handle it before the early exit. Skip a "~" behind a backslash (that is
	// the tilde accent of "Ma\~nas") or a slash (that is a URL).
	if (t.indexOf("~") >= 0) t = t.replace(/([^\\/])~/g, "$1 ");
	if (t.indexOf("\\") < 0 && t.indexOf("{") < 0) return t;
	return t
		// \"o, \'{e} — a control *symbol*, so the letter may abut it directly.
		.replace(/\\([`'"^~.])\s*\{?([A-Za-z])\}?/g,
			(m, acc, ch) => (ACCENTS[acc] && ACCENTS[acc][ch]) || ch)
		// \v{s}, \c c — a control *word*. TeX reads the longest run of letters,
		// so the argument has to be braced or separated: without that, "\varepsilon"
		// parses as \v + "arepsilon" and comes out as "arepsilon", and \cdot, \cup
		// and \underline lose their first letters the same way.
		.replace(/\\([cvuHk])(?:\{([A-Za-z])\}|[ \t]+([A-Za-z])\b)/g,
			(m, acc, a1, a2) => { const ch = a1 || a2; return (ACCENTS[acc] && ACCENTS[acc][ch]) || ch; })
		// \ss, \o, \aa and friends
		.replace(/\\(ss|ae|AE|aa|AA|[oOlL])\b\{?\}?/g, (m, k) => LIGATURES[k] || m)
		.replace(/\\\\/g, " ")           // a row break, in text, is just a space
		// Any leftover command, before the braces that keep it from over-eating.
		// A command that names a symbol keeps the space after it: TeX would eat
		// it, but "\alpha stable" reading as "αstable" is not what the author
		// meant by writing it that way.
		.replace(/\\([a-zA-Z]+)([ \t]?)/g, (m, w, sp) => (SYMBOLS[w] ? SYMBOLS[w] + sp : ""))
		.replace(/[{}]/g, "");
}

// Keys that identify the same work across a feed and the library. A DOI is
// definitive; an arXiv id is next best and survives the version suffix, so v1 in
// the library matches the v2 the feed is announcing; the bare URL is the
// fallback. Exported for test.js.
function refKeys(doi, url) {
	const out = [];
	for (const raw of [doi, url]) {
		const v = String(raw || "").trim().toLowerCase();
		if (!v) continue;
		// 2604.04661 — the version suffix is deliberately not part of the key.
		const ax = v.match(/arxiv\.org\/(?:abs|pdf)\/(\d{4}\.\d{4,5})/)
			|| v.match(/\barxiv:(\d{4}\.\d{4,5})/) || v.match(/^(\d{4}\.\d{4,5})$/);
		if (ax) out.push("arxiv:" + ax[1]);
		const d = v.match(/10\.\d{4,9}\/[^\s"<>]+/);
		if (d) out.push("doi:" + d[0].replace(/[.,;]+$/, ""));
		if (/^https?:\/\//.test(v)) {
			out.push("url:" + v.replace(/\/+$/, "").replace(/^https?:\/\/(www\.)?/, ""));
		}
	}
	return out;
}

// One row per (item, field value, collection), so an item shows up once per
// collection it is in and once per DOI/URL it carries, each row repeating that
// item's note and annotation counts. Fold that into one entry per item,
// reachable by any of its keys. Exported for test.js.
function foldLibraryRows(rows) {
	const byItem = new Map();
	const keys = new Map();
	for (const r of rows) {
		let entry = byItem.get(r.itemID);
		if (!entry) {
			byItem.set(r.itemID, entry = { id: r.itemID, colls: new Set(),
				notes: r.notes || 0, annots: r.annots || 0 });
		}
		if (r.collectionID) entry.colls.add(r.collectionID);
		// ponytail: if the library already holds two copies of one DOI, the last
		// one wins. Zotero's Duplicate Items pane is where that gets sorted out.
		for (const k of refKeys(null, r.value)) keys.set(k, entry);
	}
	return keys;
}

// What became of the deck: "17 of 24 cleared, 3 skipped for later, 4 still
// unread." Clauses with nothing to report are left out. Exported for test.js.
function deckLine(cleared, total, skipped, left) {
	if (!total) return "Nothing unread.";
	const parts = [cleared + " of " + total + " cleared"];
	if (skipped) parts.push(skipped + " skipped for later");
	if (left) parts.push(left + " still unread");
	return parts.join(", ") + ".";
}

// Pick a card from cursor+1 onwards to deal next, and say where to swap it
// from. Never the one you are on, never off the end. Exported for test.js.
function randomAhead(cursor, len, rnd = Math.random) {
	const at = cursor + 1;
	if (at >= len) return null;
	return at + Math.floor(rnd() * (len - at));
}

// The same, for a collection you were reading rather than clearing: "24 of 24
// seen." Exported for test.js.
function seenLine(seen, total, left) {
	if (!total) return "Nothing here.";
	const parts = [Math.min(seen, total) + " of " + total + " seen"];
	if (left) parts.push(left + " still to look at");
	return parts.join(", ") + ".";
}

// A span at a glance: "38 s", "6 min", "1 h 04 min". Exported for test.js.
function fmtSpan(ms) {
	const secs = Math.max(0, Math.round(ms / 1000));
	if (secs < 60) return secs + " s";
	const mins = Math.round(secs / 60);
	if (mins < 60) return mins + " min";
	return Math.floor(mins / 60) + " h " + String(mins % 60).padStart(2, "0") + " min";
}

// The sitting in one line, from [count, word] pairs — a feed deck keeps and
// discards, a collection deck changes and trashes. The pace is only worth
// printing once there are enough cards behind it to mean anything. Exported
// for test.js.
function summaryLine(counts, ms) {
	const done = counts.reduce((n, c) => n + c[0], 0);
	if (!done) return "";
	const bits = counts.filter(([n]) => n).map(([n, word]) => n + " " + word);
	bits.push(fmtSpan(ms));
	if (done >= 3 && ms >= 3000) bits.push(fmtSpan(ms / done) + " a card");
	return bits.join(" · ");
}

// "2 notes and 14 annotations" — what the old copy is worth keeping for, and
// the whole of what the question about it can tell you. Exported for test.js.
function heldPhrase(notes, annots) {
	const bits = [];
	if (notes) bits.push(notes + (notes === 1 ? " note" : " notes"));
	if (annots) bits.push(annots + (annots === 1 ? " annotation" : " annotations"));
	return bits.join(" and ") || "nothing of yours";
}

// What trashing the old copy actually costs. Its notes are yours and stand on
// their own, so they move onto the new item rather than going down with the
// old one. Annotations do not: they hang off the old PDF, pinned to positions
// on its pages, and the new version's PDF is a different file — so they stay
// with the old item, in the trash, where undo or Zotero's own trash can still
// reach them. Exported for test.js.
function oldFate(notes, annots) {
	const bits = [];
	if (notes) bits.push("its " + notes + (notes === 1 ? " note moves" : " notes move")
		+ " to the new one");
	if (annots) bits.push("its " + annots + (annots === 1 ? " annotation goes" : " annotations go")
		+ " to the trash with it");
	return bits.join(", ") || "it holds nothing of yours";
}

// arXiv puts a routing header on every abstract:
//   "arXiv:2506.13429v2 Announce Type: replace \nAbstract: <the actual text>"
// The announce type is worth a glance (a revision of something you already
// looked at reads differently from a new paper), the rest is chrome.
// Nothing here parses XML, but the importer upstream does: a feed with junk
// after its document element leaves Gecko's own error page in the abstract —
// "<parsererror>XML Parsing Error: … Location: moz-nullprincipal:… " and then a
// <sourcetext> holding the description it was reading when it gave up. That
// half is the post, so keep it and drop the report of the accident.
// ponytail: the caret line the error draws under the offending column goes with
// it. Recovering the exact column of a feed you cannot fix is not worth a line.
// Exported for test.js.
function unparserError(raw) {
	const t = String(raw || "");
	if (!/^\s*<parsererror[\s>]/i.test(t)) return t;
	const m = /<sourcetext>([\s\S]*?)(?:<\/sourcetext>|$)/i.exec(t);
	if (!m) return t;
	// The source sits in the error page as text, so its own markup arrived
	// escaped and has to be markup again — otherwise the card shows "<p>" for
	// the same reason it was showing "<parsererror>".
	return m[1].replace(/\s*\^\s*$/, "")
		.replace(/&lt;/g, "<").replace(/&gt;/g, ">")
		.replace(/&quot;/g, '"').replace(/&#0*39;|&apos;/gi, "'")
		.replace(/&amp;/g, "&")
		.trim();
}

function splitAbstract(text) {
	const t = unparserError(text).trim();
	const m = t.match(/^arXiv:\S+\s+Announce Type:\s*([a-z-]+)\s*/i);
	let kind = m ? m[1].toLowerCase() : "";
	let body = m ? t.slice(m[0].length) : t;
	// arXiv labels the body "Abstract:", zbMATH labels it "Summary:" — on a card
	// that already knows what it is showing, both are pure noise.
	body = body.replace(/^(Abstract|Summary):\s*/i, "").trim();
	return { kind, body };
}

// --- LaTeX ------------------------------------------------------------------

// Formulas are typeset by KaTeX, which is bundled with this plugin. It is the
// real thing: environments, \left…\right that stretches, \begin{cases}, author
// macros — everything a feed's LaTeX can contain.
//
// It is loaded once into a plain object rather than into the riffle window.
// That is the target loadSubScript is happiest with — it is how Zotero loads
// plugin bootstraps — and it means KaTeX never needs a `document` of its own:
// renderToString gives back markup, which is then parsed into the card.
let rootURI = null;    // plugin root, set at startup
let katexLib = null;   // the library, once loaded
let katexCSS = null;   // its stylesheet, with the font URLs made absolute
let katexError = "";   // why it is missing, so a card can say so

// A replaced .xpi keeps its old entry in the platform's zip cache, so the first
// read out of the new one fails with "Error opening input stream". Reinstalling
// the same version is when this bites, since nothing else about the file changed.
// Dropping the stale entry is what the add-on manager itself does after it swaps
// a file in. Harmless when the plugin is installed from a directory instead.
function flushPluginCache() {
	safe(() => {
		const { interfaces: Ci } = Components;
		const jar = Services.io.newURI(rootURI)
			.QueryInterface(Ci.nsIJARURI).JARFile
			.QueryInterface(Ci.nsIFileURL).file;
		Services.obs.notifyObservers(jar, "flush-cache-entry");
	});
}

async function loadKatex() {
	if (katexLib || katexError || !rootURI) return;
	// Two goes: a first failure is usually the stale cache entry above, and the
	// read after flushing it succeeds.
	for (let attempt = 0; attempt < 2; attempt++) {
		try {
			// Hand the bundle the CommonJS hooks its UMD header checks for
			// first: seeing `module` and `exports` as objects, it assigns to
			// module.exports. That is deterministic. The other branch assigns to
			// `globalThis`, and under loadSubScript the target object is only on
			// the scope chain — the global stays whatever compartment the script
			// was compiled in, so the library would land somewhere we never look.
			const scope = { module: { exports: {} } };
			scope.exports = scope.module.exports;
			Services.scriptloader.loadSubScript(rootURI + "katex.min.js", scope, "UTF-8");
			const lib = typeof scope.module.exports.renderToString === "function"
				? scope.module.exports
				: scope.katex;
			if (!lib || typeof lib.renderToString !== "function") {
				throw new Error("katex.min.js ran but exported no renderToString");
			}
			const css = await Zotero.File.getResourceAsync(rootURI + "katex.min.css");
			// The stylesheet is inlined, so its relative font URLs would
			// otherwise resolve against about:blank. Absolute against the
			// plugin root instead.
			katexCSS = css.replace(/url\(fonts\//g, "url(" + rootURI + "fonts/");
			katexLib = lib;
			return;
		}
		catch (e) {
			if (attempt === 0) { flushPluginCache(); continue; }
			oops(e);
			katexError = (e && e.message) || String(e);
		}
	}
}

// KaTeX's own stylesheet, injected once per document.
function ensureKatexCSS(w) {
	if (!katexCSS) return;
	safe(() => {
		const doc = w.document;
		if (doc.getElementById("katex-css")) return;
		const style = el(doc, "style", null, katexCSS);
		style.id = "katex-css";
		(doc.head || doc.documentElement).append(style);
	});
}

// KaTeX's output is markup we generated ourselves, so it is parsed straight in
// rather than sanitized — and it is built from `tex` with trust:false, which is
// what keeps a feed from smuggling anything through it.
// An equation number belongs beside the equation, not on top of it. KaTeX puts
// \tag inside .katex-html and pins it absolutely at the right edge, where any
// equation wide enough to reach it ends up underneath. Lift it out to sit as
// the display block's own last child, and the two become a flex row: maths in a
// strip that scrolls if it must, number parked at the margin.
function liftTag(frag) {
	safe(() => {
		for (const box of frag.querySelectorAll(".katex-display")) {
			const tag = box.querySelector(":scope > .katex > .katex-html > .tag");
			if (!tag) continue;
			// A number on one side only would shove the equation off centre, and
			// a numbered display would no longer line up with an unnumbered one.
			// An invisible copy on the other side is what keeps it centred on
			// the measure, the way it sits on a page.
			const spacer = tag.cloneNode(true);
			spacer.className = "tag spacer";
			spacer.setAttribute("aria-hidden", "true");
			box.prepend(spacer);
			box.append(tag);
			box.classList.add("tagged");
		}
	});
}

// One DOMParser per window, reused across every formula and HTML snippet so a
// math-heavy post does not allocate hundreds of parser instances. WeakMap keys
// by the window, so closing it frees the parser automatically.
const parsers = new WeakMap();
function docParser(doc) {
	const view = doc && doc.defaultView;
	if (!view || !view.DOMParser) return null;
	let p = parsers.get(view);
	if (!p) {
		p = new view.DOMParser();
		parsers.set(view, p);
	}
	return p;
}

function katexFragment(doc, html) {
	return safe(() => {
		const p = docParser(doc);
		if (!p) return null;
		const parsed = p.parseFromString(html, "text/html");
		const frag = doc.createDocumentFragment();
		for (const n of [...parsed.body.childNodes]) frag.append(doc.importNode(n, true));
		return frag;
	}, null);
}

// "\\color" means two different things and feeds contain both. MathJax reads
// "\\color{red}{x}" as two arguments and tints only x; LaTeX reads "\\color{red}"
// as a switch tinting the rest of the group. They are told apart by what follows
// the colour — a brace is the argument form — so rewrite that one to
// "\\textcolor", which is unambiguous, and leave the switch form for KaTeX to
// handle as LaTeX specifies. Supporting both beats choosing.
//
// ponytail: syntactic, so "{\\color{red} {x} y}" — a switch whose next token is
// a group — is read as the argument form and tints only x. Nothing in the
// delimiters can distinguish that case; TeX itself needs the macro definition.
function normalizeColor(tex) {
	return tex.replace(/\\color(?![a-zA-Z])(\s*\{[^{}]*\})\s*\{/g, "\\textcolor$1{");
}

// MathJax on the arXiv page renders a bare "#" as the character the author
// meant by it; TeX and KaTeX both read it as a macro parameter and refuse the
// whole formula, so "\text{# of $j$-cycles}" came out as raw source across the
// card. Escaping it is what the author should have written.
// Two hashes are not that character and must survive: the one opening a hex
// colour, which is KaTeX's own syntax, and a real macro parameter, in the \def
// a feed occasionally carries. Exported for test.js.
function normalizeTex(tex) {
	return normalizeColor(tex).replace(/(?<!\\)#(?![0-9A-Fa-f]{3,8}\b|\d)/g, "\\#");
}

// Cache KaTeX's rendered HTML strings across repeated symbols ($x$, $\mathbb{R}$,
// etc.) in long posts and across cards in a sitting.
const katexCache = makeLRU(KATEX_CACHE_MAX);

function renderMathHTML(tex, display) {
	if (!katexLib) return null;
	const key = (display ? "D\u0000" : "I\u0000") + tex;
	const hit = katexCache.get(key);
	if (hit !== undefined) return hit;
	// throwOnError keeps one bad formula from taking out the card: KaTeX
	// renders what it can and marks the rest. trust:false refuses \href and
	// friends — this is a feed, and it does not get to inject links.
	// KaTeX's own \color stays a switch, as LaTeX specifies; normalizeTex
	// has already turned the argument form into \textcolor above.
	const html = safe(() => katexLib.renderToString(normalizeTex(tex), {
		displayMode: !!display, throwOnError: false, strict: false, trust: false,
	}), null);
	if (html) katexCache.set(key, html);
	return html;
}

// One formula, typeset into `parent`.
function mathInto(doc, parent, tex, display) {
	if (katexLib) {
		const html = renderMathHTML(tex, display);
		const frag = html && katexFragment(doc, html);
		if (frag) { liftTag(frag); parent.append(frag); return; }
	}
	// KaTeX missing or refused it: the source reads better than nothing.
	parent.append(typography(deLatex(tex)));
}

// --- reading what the feed actually stored ---------------------------------
//
// Zotero HTML-parses every feed abstract before storing it, so what comes back
// is serialised HTML — for arXiv and zbMATH too, which sent plain text. That has
// one destructive consequence: a "<" in maths ("$i<j$") was read as a tag, and
// the words following it were re-serialised as its attributes.
//
// So there is one honest way to read this back: hand it to the platform's own
// parser and decide from the resulting tree which kind of source it was. The
// parser already handles entities, malformed markup and nesting correctly;
// hand-written regexes for those only ever approximate it.

// The one shape the round trip below cannot survive. An incomplete tag at the
// end of the input is dropped whole rather than repaired, so a "<" that came
// out of maths — "at most $i<j$." — takes the rest of the abstract with it, and
// unparse() cannot serialise back what was never in the tree. Everything else
// survives, including the words re-serialised as a tag's attributes, which is
// the damage the parse is here to undo in the first place.
// ponytail: the whole string is held back, though only its tail is at risk.
// Parse the head and keep the tail raw if an abstract ever needs both.
const eatsTail = (s) => {
	const i = s.lastIndexOf("<");
	return i >= 0 && /^<[a-zA-Z/]/.test(s.slice(i)) && s.indexOf(">", i) < 0;
};

function parseHTML(doc, raw) {
	const p = docParser(doc);
	const s = String(raw || "");
	if (!p || !/[<&]/.test(s) || eatsTail(s)) return null;
	return safe(() => p.parseFromString(s, "text/html"), null);
}

// The inverse of what the importer did. In a plain-text feed nothing was ever
// markup, so every element the parser found here is damage: serialise it back
// to the characters it was made from. Not all of it returns — HTML lowercases
// attribute names and silently drops duplicates, so a word repeated inside the
// span is gone for good — but the formula and the sentence come back.
function unparse(node, out) {
	for (const c of node.childNodes) {
		if (c.nodeType === 3) { out.push(c.nodeValue); continue; }
		if (c.nodeType !== 1) continue;
		out.push("<" + c.localName);
		for (const a of c.attributes || []) {
			// The serialiser added this; the abstract never contained it.
			if (a.name === "xmlns") continue;
			out.push(" " + a.name + (a.value ? "=" + a.value : ""));
		}
		out.push(">");
		unparse(c, out);
	}
	return out;
}

// unparse() puts back most of what the importer's parser mangled, but not all:
// the words after a misread "<" were taken for attributes, and a sanitiser that
// drops attributes drops them with it — leaving the abstract stopped
// mid-sentence with no sign that anything is missing. Two marks together say so:
// a tag whose name is really a piece of the prose, and no closing punctuation.
// Across a 4,100-abstract library that is four items, every one of them
// genuinely mutilated; the fifteen misread tags whose sentences still finish are
// left alone. Exported for test.js.
function importerCut(raw) {
	const s = String(raw || "").trim();
	if (!s) return false;
	const tags = /<\/?([a-zA-Z][^\s>\/]*)/g;
	let bogus = false;
	for (let m; (m = tags.exec(s));) {
		if (!/^[a-z][a-z0-9-]*$/i.test(m[1])) { bogus = true; break; }
	}
	// The same damage in its other shape. When the bogus tag ran to the end of
	// the abstract there was no ">" to close it, so the parser dropped it whole
	// and no "<" survives for the scan above to find — only text that stops
	// mid-sentence. What does survive is the "$" it cut in half: arXiv writes
	// "$0<H<1/2$", and a cut inside one always leaves an odd number behind.
	// Odd on its own is not enough — "raised $5 million" is odd and intact — so
	// it counts only where the abstract has real maths in it as well, which is
	// splitMath's judgement rather than a second guess at it here.
	const odd = (s.replace(/\\\$/g, "").match(/\$/g) || []).length % 2 === 1;
	const open = odd && splitMath(s).some((r) => r.math);
	// Cut inside the *first* formula, so there is no second one to corroborate
	// the odd "$" against: "Let $1" is all that survived "Let $1<p<\infty$".
	// What tells it from money is where the text stops — a currency sign is
	// followed by an amount and then more sentence ("worth $2 million"), while
	// a cut leaves the delimiter opened on a fragment of a token and nothing
	// after it at all.
	const tail = s.replace(/\\\$/g, "x").split("$").pop();
	const stub = odd && !!tail && !/\s/.test(tail);
	// A tag at the very end is the serialiser's, not the author's last word.
	return (bogus || open || stub) && !/[.!?)\]}$"”]$/.test(s.replace(/<[^>]*>$/, "").trim());
}

// A feed cannot run MathJax, so a site that typesets on the page ships its
// formulas to the feed as pictures instead — with the LaTeX itself in the URL.
// Two conventions cover essentially all of them: CodeCogs puts the source
// straight in the query, WordPress and friends put it in a "latex" parameter.
// The sizing and colour macros are about the picture, not the maths.
// Exported for test.js.
function imgMath(src) {
	const u = String(src || "");
	const named = u.match(/[?&](?:latex|chl|math)=([^&]*)/i);
	const codecogs = u.match(/latex\.codecogs\.com\/[a-z]+\.[a-z]+\?(.*)$/i);
	const q = named ? named[1] : codecogs && codecogs[1];
	if (!q) return null;
	const tex = safe(() => decodeURIComponent(q.replace(/\+/g, " ")), null);
	if (!tex) return null;
	return tex.replace(/\\(?:dpi|bg|fg)\s*\{[^}]*\}/g, "")
		.replace(/\\(?:bg|fg)_[a-z]+/gi, "")
		.replace(/\\(?:inline|tiny|small|large|huge|LARGE|Huge)\b/g, "")
		.trim() || null;
}

// Those pictures, turned back into formulas before the sanitizer drops every
// <img> along with the tracking pixels. Nothing is fetched: the source was in
// the address all along, and it gets typeset like any other formula. An image
// standing alone in its paragraph was display maths on the page, and says so.
function inlineImgMath(doc, raw) {
	const s = String(raw || "");
	if (!/<img/i.test(s)) return s;
	return safe(() => {
		const parsed = parseHTML(doc, s);
		if (!parsed) return s;
		let hit = false;
		for (const img of parsed.querySelectorAll("img")) {
			const tex = imgMath(img.getAttribute("src"));
			if (!tex) continue;
			hit = true;
			const alone = !(img.parentNode.textContent || "").trim()
				&& img.parentNode.querySelectorAll("img").length === 1;
			const d = alone ? "$$" : "$";
			img.replaceWith(parsed.createTextNode(d + tex + d));
		}
		return hit ? parsed.body.innerHTML : s;
	}, s);
}

// Plain text, whatever the importer did to it on the way in.
function sourceText(doc, raw) {
	const parsed = parseHTML(doc, raw);
	return parsed ? unparse(parsed.body, []).join("") : String(raw || "");
}

// Split text into alternating plain and math runs. Three delimiter styles turn
// up across these feeds: arXiv writes $...$ and $$...$$, zbMATH writes \(...\)
// and \[...\] — and zbMATH is the larger feed, so both have to work. A "$"
// escaped as "\$" is a literal dollar and must not open math, and an unbalanced
// delimiter is left exactly as found rather than swallowing the rest of the text.
// Outside academic feeds a "$" is a currency sign far more often than a maths
// delimiter — "raised $5 million and $10 million" must not become an equation.
// So a $...$ run has to look like maths: a TeX command, a script or a group; or
// a single token; or something with no words in it. The \(...\) and \[...\]
// forms are unambiguous and skip the test.
function looksLikeMath(s) {
	if (/[\\^_{}]/.test(s)) return true; // a command, a script, a group
	if (!/\s/.test(s)) return true;       // one token: "$n$", "$x+y$"
	return !/[a-z]{3,}/.test(s);          // prose has words; "$x + y$" has none
}

// Display environments a feed may write with no delimiters around them at all.
// LaTeX needs none — \begin{align*} is already display maths — and MathJax on
// the arXiv page renders it, so an author has no reason to add any. Left as
// prose the run reaches deLatex(), which strips every command and turns the
// equation into "align* i _t u +2||^u".
const ENVS = /^\\begin\{(align|alignat|equation|eqnarray|gather|multline|split|flalign)(\*?)\}/;

// The length cap is there to catch a delimiter that never closed and swallowed
// the paragraph. An environment cannot do that — it was taken only because its
// own \end was found — so it gets a higher ceiling, still bounded so a malformed
// multi-page block cannot choke KaTeX. Exported for test.js.
function fitsAsMath(tex) {
	return tex.length <= MATH_CAP || (ENVS.test(tex) && tex.length <= ENV_MATH_CAP);
}

function splitMath(text) {
	const s = text || "";
	const out = [];
	let plain = "";
	let i = 0;
	const flush = () => { if (plain) { out.push({ math: false, display: false, text: plain }); plain = ""; } };

	while (i < s.length) {
		const c = s[i];

		if (c === "\\") {
			// A bare environment is its own delimiter: take it whole, through to
			// the \end that closes it, and hand KaTeX the lot in display mode.
			const env = ENVS.exec(s.slice(i));
			if (env) {
				const tail = "\\end{" + env[1] + env[2] + "}";
				const end = s.indexOf(tail, i);
				if (end >= 0) {
					flush();
					out.push({ math: true, display: true, text: s.slice(i, end + tail.length) });
					i = end + tail.length;
					continue;
				}
			}
			const open = s[i + 1];
			const close = open === "(" ? "\\)" : open === "[" ? "\\]" : "";
			if (close) {
				const end = s.indexOf(close, i + 2);
				if (end < 0) { plain += s.slice(i); break; } // unbalanced
				flush();
				out.push({ math: true, display: open === "[", text: s.slice(i + 2, end) });
				i = end + 2;
				continue;
			}
			plain += s.slice(i, i + 2); // an escaped literal: \$ \% \\
			i += 2;
			continue;
		}

		if (c !== "$") { plain += s[i++]; continue; }

		const display = s[i + 1] === "$";
		const start = i;
		let j = i + (display ? 2 : 1);
		let body = "";
		let closed = false;
		let depth = 0;
		while (j < s.length) {
			if (s[j] === "\\" && j + 1 < s.length) { body += s.slice(j, j + 2); j += 2; continue; }
			const c = s[j];
			// A "$" inside a group belongs to the formula, not to its delimiters:
			// "$$\tag{$\ast$}...$$" is one run, and closing at the first bare "$"
			// left \tag{ as the whole equation and shredded the rest of the line.
			if (c === "{") depth++;
			else if (c === "}") depth = Math.max(0, depth - 1);
			// Display maths is closed by "$$", never by a single "$".
			else if (c === "$" && depth === 0 && (!display || s[j + 1] === "$")) {
				closed = true;
				break;
			}
			body += s[j++];
		}
		if (!closed) { plain += s.slice(start); break; } // unbalanced
		if (!display && !looksLikeMath(body)) {
			// Not maths: keep the "$" and rescan from just after it, so the one
			// that closed this run is free to open a real one.
			plain += s[start];
			i = start + 1;
			continue;
		}
		flush();
		out.push({ math: true, display, text: body });
		i = j + (display ? 2 : 1);
	}
	flush();
	return out;
}

// "Pabst, Hofert, Schötz" — but stop before the list eats the card.
function authorLine(creators, max = 8, sep = " · ") {
	const names = creators.map((c) => deLatex(
		c.fieldMode === 1 ? c.lastName : [c.firstName, c.lastName].filter(Boolean).join(" ")
	).trim()).filter(Boolean);
	if (names.length <= max) return names.join(sep);
	return names.slice(0, max).join(sep) + sep + "+" + (names.length - max) + " more";
}

// Zotero dates are multipart ("2026-08-26 2026-08-26 04:00:00"); the leading
// token is the part worth showing.
function shortDate(d) {
	const m = (d || "").match(/\d{4}-\d{2}-\d{2}|\d{4}/);
	return m ? m[0] : (d || "").trim();
}

// What there is to copy off a card, most likely first. A feed fills in whatever
// it feels like, so a field that is not there is no row rather than an empty
// one — a menu of five things you can actually paste beats one of nine where
// four do nothing. Exported for test.js.
// A citation key the way everyone writes one by hand: first author, year, first
// word of the title that carries any meaning. Better BibTeX's own key is used
// instead wherever there is one — see citeKey() — so this is for the items that
// have none, which on a feed deck is all of them.
// ponytail: one pattern, no formula setting. Someone who wants their own
// pattern has Better BibTeX, and this defers to it.
// Exported for test.js.
const KEY_SKIP = new Set(["a", "an", "the", "on", "of", "in", "for", "and", "to",
	"with", "some", "new", "note", "notes"]);

function makeKey(lastName, year, title) {
	const plain = (s) => norm(deLatex(String(s || "")))
		.normalize("NFD").replace(/[^a-zA-Z0-9 ]/g, "").trim();
	const who = plain(lastName).split(/\s+/).filter(Boolean).pop() || "";
	const word = plain(title).split(/\s+/).filter((w) => w && !KEY_SKIP.has(w))[0] || "";
	const key = who.toLowerCase() + (year || "") + word.toLowerCase();
	// A key made of nothing is not a key: no author and no title leaves the
	// year, which nobody would cite by.
	return who || word ? key : "";
}

// Better BibTeX keeps the citation keys where it is installed, and its key is
// the one you actually cite with — copying a different one from here would be
// wrong in the only way that matters. Looked up at the moment of use rather
// than held onto, the same care Reading Time gets and for the same reason: a
// plugin that is not there this second was there last second. A feed item has
// no key of its own, but the copy already in your library does, and that is the
// item a citation would point at anyway.
function citeKey(item) {
	if (!item) return "";
	const copy = isFeedMode() ? libraryCopy(item) : null;
	const id = (copy && copy.id) || item.id;
	const row = safe(() => Zotero.BetterBibTeX.KeyManager.get(id), null);
	const got = row && (row.citationKey || row.citekey);
	if (got) return String(got);
	const who = safe(() => item.getCreators(), [])[0] || {};
	return makeKey(who.lastName || who.name || "",
		shortDate(safe(() => item.getField("date"), "") || "").slice(0, 4),
		safe(() => item.getField("title"), ""));
}

function copyChoices({ title, authors, year, doi, url, abstract, key }) {
	const out = [];
	const ref = [authors, year && "(" + year + ")", title].filter(Boolean).join(" ");
	if (ref) out.push({ name: "Reference", text: /[.!?]$/.test(ref) ? ref : ref + "." });
	// One link row, not two: the item's own URL when it has one, and the DOI
	// resolver when that is all there is. The bare DOI gets its own row below.
	const link = url || (doi && "https://doi.org/" + doi);
	if (link) out.push({ name: "Link", text: link });
	if (doi) out.push({ name: "DOI", text: doi });
	if (key) out.push({ name: "Citation key", text: key });
	if (title) out.push({ name: "Title", text: title });
	if (abstract) out.push({ name: "Abstract", text: abstract });
	return out;
}

// Split a tag box into finished tags. Commas end a tag; the trailing fragment
// is what the user is still typing, so it is returned separately.
function splitTags(text) {
	const parts = (text || "").split(",");
	const partial = parts.pop();
	return { done: parts.map((s) => s.trim()).filter(Boolean), partial: partial.trim() };
}

// --- prefs -----------------------------------------------------------------

let geometry = { feed: null, collection: null }; // remembered per deck

function loadScale() {
	const v = parseFloat(Zotero.Prefs.get(SIZE_PREF));
	if (v >= SIZE_MIN && v <= SIZE_MAX) fontScale = v;
}

// Zotero's own font-size setting is the baseline, so the window starts out
// matching the rest of the app; +/- adjusts from there. Everything in the
// stylesheet is in rem, so this one number moves the card, the maths and the
// chrome together.
// The effective rem: Zotero's own font-size setting times your +/- adjustment.
function fontPx() {
	const z = parseFloat(safe(() => Zotero.Prefs.get("fontSize"), 1)) || 1;
	return BASE_PX * z * fontScale;
}

function applyFontSize(w) {
	const px = fontPx();
	safe(() => { w.document.documentElement.style.fontSize = px.toFixed(2) + "px"; });
	return px;
}

function loadState() {
	const was = safe(() => JSON.parse(Zotero.Prefs.get(STATE_PREF) || "null"), null);
	if (!was) return;
	// One deck, one geometry, is what the pref used to hold.
	if (was.geometry && was.geometry.w) geometry.feed = was.geometry;
	if (was.feed) geometry.feed = was.feed;
	if (was.collection) geometry.collection = was.collection;
	// A width that is only what the default used to be was nobody's choice, and
	// the hint bar has grown a key since — it would wrap in it. Widths anyone
	// actually dragged to are left alone.
	if (geometry.collection && OLD_COLL_W.includes(geometry.collection.w)) {
		geometry.collection = null;
	}
}

function saveState(w) {
	safe(() => {
		if (w && !w.closed && w.outerWidth > 200) {
			geometry[mode] = { w: w.outerWidth, h: w.outerHeight, x: w.screenX, y: w.screenY };
		}
		Zotero.Prefs.set(STATE_PREF, JSON.stringify(geometry));
	});
}

// A window remembered on one screen can be off every screen on the next launch.
// Always WIN_W by WIN_H, shrunk only if the display is smaller than that.
function defaultSize(main) {
	const screen = safe(() => main.screen, null);
	const wide = isFeedMode() ? WIN_W : COLL_W;
	const tall = isFeedMode() ? WIN_H : COLL_H;
	const availW = (screen && screen.availWidth) || wide;
	const availH = (screen && screen.availHeight) || tall;
	return { w: Math.min(wide, availW - 40), h: Math.min(tall, availH - 60) };
}

function features(main) {
	const g = geometry[mode];
	if (!g || !(g.w > 200) || !(g.h > 200)) {
		const d = defaultSize(main);
		return `chrome,centerscreen,resizable,scrollbars,width=${d.w},height=${d.h}`;
	}
	let where = "centerscreen";
	const screen = safe(() => main.screen, null);
	if (screen && g.x > -g.w + 100 && g.y >= 0
		&& g.x < screen.availWidth - 100 && g.y < screen.availHeight - 100) {
		where = `screenX=${Math.round(g.x)},screenY=${Math.round(g.y)}`;
	}
	return `chrome,resizable,scrollbars,width=${Math.round(g.w)},height=${Math.round(g.h)},${where}`;
}

// --- data ------------------------------------------------------------------

// Unread feed items, newest first. Only the ids: hydrating 2000-odd items to
// show one card would make opening the window the slow part of the workflow.
async function loadIDs(scope) {
	// One feed, several of them for a group, or none at all for every feed.
	const libs = Array.isArray(scope) ? scope : (scope ? [scope] : []);
	// A group whose feeds have all gone deals nothing, rather than everything.
	if (Array.isArray(scope) && !libs.length) return [];
	const args = [];
	let sql = "SELECT i.itemID FROM feedItems fi "
		+ "JOIN items i ON i.itemID = fi.itemID "
		+ "LEFT JOIN itemData d ON d.itemID = i.itemID AND d.fieldID = "
		+ "(SELECT fieldID FROM fields WHERE fieldName = 'date') "
		+ "LEFT JOIN itemDataValues v ON v.valueID = d.valueID "
		+ "WHERE fi.readTime IS NULL";
	if (libs.length) {
		sql += " AND i.libraryID IN (" + libs.map(() => "?").join(",") + ")";
		args.push(...libs);
	}
	// The date field is stored ISO-first, so a lexical sort is a date sort.
	sql += " ORDER BY v.value DESC, i.itemID DESC";
	return (await Zotero.DB.columnQueryAsync(sql, args)) || [];
}

// The items of one collection, in the order the collections pane shows them:
// what is in the collection itself (plus subcollections when `deep` is on), and
// regular items only — an attachment or a note is not a card. Read straight from
// SQL so opening a large collection never hydrates every item's itemData upfront.
async function loadCollectionIDs(collectionID) {
	const c = safe(() => Zotero.Collections.get(collectionID), null);
	if (!c) return [];
	const collIDs = new Set([c.id]);
	if (deep) {
		for (const d of safe(() => c.getDescendents(false, "collection"), [])) {
			if (d && Number.isInteger(d.id)) collIDs.add(d.id);
		}
	}
	const list = [...collIDs].map((n) => Number(n) | 0).filter((n) => n > 0);
	if (!list.length) return [];
	const sql = "SELECT i.itemID FROM items i "
		+ "WHERE i.itemID IN (SELECT itemID FROM collectionItems WHERE collectionID IN ("
		+ list.join(",") + ")) "
		+ "AND i.itemTypeID NOT IN (SELECT itemTypeID FROM itemTypes "
		+ "WHERE typeName IN ('attachment','note','annotation')) "
		+ "AND i.itemID NOT IN (SELECT itemID FROM deletedItems) "
		+ "ORDER BY i.dateAdded DESC, i.itemID DESC";
	return (await Zotero.DB.columnQueryAsync(sql)) || [];
}

// Keep a window of items loaded around the cursor. Called on every advance;
// the ones already in `cache` cost nothing.
// Items outside the window around the cursor are dropped. Without this,
// riffling a 2,000-item backlog ends with every item ever shown still loaded —
// the sliding window was doing the fetching but none of the forgetting.
function evict(from) {
	if (cache.size <= AHEAD + BEHIND) return;
	const keep = new Set(ids.slice(Math.max(0, from - BEHIND), from + AHEAD));
	for (const id of cache.keys()) if (!keep.has(id)) cache.delete(id);
}

async function hydrate(from) {
	evict(from);
	const want = ids.slice(from, from + AHEAD).filter((id) => !cache.has(id));
	if (!want.length) return;
	const items = await Zotero.Items.getAsync(want);
	// getAsync returns objects carrying only primary data. getField(),
	// getCreators() and getTags() each demand their own data type and throw
	// UnloadedDataException without it — which rendered a card with a working
	// header and nothing under it. Tags are needed even when a feed sends none:
	// Zotero.Item#clone reads them, so filing throws without this.
	// One bulk load per batch, not per item.
	await Zotero.Items.loadDataTypes(items, ["itemData", "creators", "tags"]);
	for (const it of items) cache.set(it.id, it);
}

// Every feed, plus an "all" row, ordered by how much is waiting in each. The
// counts are Zotero's own, so they agree with the collections pane.
function feedRows() {
	const feeds = safe(() => Zotero.Feeds.getAll(), [])
		.map((f) => ({ id: f.libraryID, name: f.name, n: safe(() => f.unreadCount, 0) }))
		.sort((a, b) => b.n - a.n || a.name.localeCompare(b.name));
	const total = feeds.reduce((sum, f) => sum + f.n, 0);
	return [{ id: null, name: "All feeds", n: total }].concat(feeds);
}

// Everything f can deal from: both halves of the list, the one you are in
// first, each row saying which half it came from so picking it knows whether
// it is switching feed, collection, or mode.
function deckRows(feed, feeds, cols, groups) {
	const tag = (rows, coll) => rows.map((r) => ({ ...r, coll }));
	// Groups first, whichever half you are in: there are a handful of them
	// against a library's worth of everything else, and a list you keep is a
	// list you meant.
	return (groups || []).map((r) => ({ ...r, group: true }))
		.concat(feed
			? tag(feeds, false).concat(tag(cols, true))
			: tag(cols, true).concat(tag(feeds, false)));
}

// "@f" and "@c" in front of the query keep the list to one half of it: with a
// few hundred collections in there, a feed whose exact name you have forgotten
// is otherwise three letters and a lot of scrolling. Returns the query with the
// prefix taken off, and null for "no prefix, keep everything".
// ponytail: a collection actually named "@foo" is now searched as "oo" — find
// it by any other three letters in its name.
function deckSift(q) {
	const m = /^@([fcg])\s*/i.exec(q);
	return m ? { q: q.slice(m[0].length), kind: m[1].toLowerCase() } : { q, kind: null };
}

// Which half — or third — of the list a row is in, against what @f, @c and @g
// asked for. Exported for test.js.
const deckKind = (r) => (r.group ? "g" : r.coll ? "c" : "f");

// The row for the deck on screen, which is the one the picker opens on: `here`
// is a libraryID in feed mode and a collection id in collection mode, and the
// two can collide, so which half a row is in decides before the id does.
const isDeckHere = (r, feed, here, hereGroup) => (r.group
	? r.id === hereGroup
	// A group is dealt, so no single feed is the deck even though one of them
	// holds the card in front of you.
	: !hereGroup && r.coll === !feed && r.id === here);


// --- reading the feed ourselves ---------------------------------------------
//
// The importer's copy of an item is not the only one there is. The feed is a URL
// Zotero already fetches on its own schedule — so asking for it again contacts
// nothing new — and one request carries every item in it. Parsed as XML first,
// which is what a feed is, and as HTML when that fails: the HTML parser has no
// such thing as malformed input, which is the whole point on a feed whose XML is
// exactly what went wrong.
const feedDocs = new Map(); // libraryID → Promise<Document>, one fetch a sitting

function parseFeed(doc, text) {
	const p = docParser(doc);
	if (!p || !String(text || "").trim()) return null;
	const xml = safe(() => p.parseFromString(text, "text/xml"), null);
	if (xml && !xml.querySelector("parsererror")) return xml;
	return safe(() => p.parseFromString(text, "text/html"), null);
}

function fetchFeed(doc, libraryID) {
	if (feedDocs.has(libraryID)) return feedDocs.get(libraryID);
	const url = safe(() => Zotero.Feeds.get(libraryID).url, null);
	const job = !url || !Zotero.HTTP ? Promise.resolve(null)
		// Ten seconds, because the keys are held while this runs: a feed that is
		// not answering should give the deck back rather than hold it.
		: Zotero.HTTP.request("GET", url, { responseType: "text", timeout: 10000 })
			.then((xhr) => {
				const fdoc = parseFeed(doc, (xhr && (xhr.responseText || xhr.response)) || "");
				return fdoc && feedIndex(fdoc);
			});
	feedDocs.set(libraryID, job);
	// A feed that was down, or a laptop that was, is worth asking again.
	job.catch(() => feedDocs.delete(libraryID));
	return job;
}

// A namespace prefix is the parser's business, not ours: "content:encoded" comes
// back as "encoded" from the XML parse and whole from the HTML one.
const tagName = (e) => String(e.localName || "").toLowerCase().replace(/^[a-z]+:/, "");

// The feed's link and the importer's copy of it differ in ways that do not
// matter — the scheme, a trailing slash, a tracking query. Exported for test.js.
const linkKey = (s) => String(s || "").trim()
	.replace(/^https?:\/\//i, "").replace(/[?#].*$/, "").replace(/\/+$/, "").toLowerCase();

// Every address an entry offers. Read off attributes as well as text because
// Atom puts its link in an href, and because <link> is a void element to the
// HTML parser — on the malformed feeds that is the parse in use, and an RSS
// link's address ends up as a text node beside it rather than inside it.
function entryLinks(entry) {
	const out = [];
	for (const e of entry.getElementsByTagName("*")) {
		const href = safe(() => e.getAttribute("href"), null);
		if (href) out.push(href);
		if (/^(link|guid|id)$/.test(tagName(e))) out.push(e.textContent || "");
	}
	return out;
}

const flatText = (s) => String(s || "").replace(/\s+/g, " ").trim().toLowerCase();

// The feed indexed the way a card asks about it: every address an entry offers,
// and its title for the feeds that link somewhere else than the importer
// recorded. Built once, because the alternative is scanning the whole document
// again for every card in the deck. First entry wins a key it shares.
function feedIndex(fdoc) {
	const by = new Map();
	const put = (k, e) => { if (k && !by.has(k)) by.set(k, e); };
	for (const e of fdoc.getElementsByTagName("*")) {
		if (!/^(item|entry)$/.test(tagName(e))) continue;
		for (const l of entryLinks(e)) put(linkKey(l), e);
		for (const c of e.getElementsByTagName("*")) {
			if (tagName(c) !== "title") continue;
			// Never key an entry on an empty title, or every untitled item in the
			// deck would match it.
			const t = flatText(c.textContent);
			if (t) put("title:" + t, e);
			break;
		}
	}
	return by;
}

const indexEntry = (by, url, title) => (by
	&& (by.get(linkKey(url)) || by.get("title:" + flatText(title)))) || null;

// What the feed says about it — the excerpt it publishes for readers, which is
// also the field Zotero would have stored had its parse worked. content:encoded
// carries the whole post on the feeds that have both, and a card is for deciding
// about a paper rather than reading it, so the full text is the fallback and not
// the prize: without an excerpt something is better than an empty card.
// ponytail: no length cap on the way in. The card scrolls, and a feed that only
// ships full posts shipped them before any of this too.
function entryBody(entry) {
	const kids = [...entry.getElementsByTagName("*")];
	const pick = (name) => {
		const hit = kids.find((e) => tagName(e) === name);
		return hit ? (hit.textContent || "").trim() : "";
	};
	return pick("description") || pick("summary") || pick("content") || pick("encoded") || "";
}

// A feed whose importer copy is never right — n-Category Cafe's XML has not
// parsed in a long time — is worth marking once rather than rescuing a deck at
// a time. Kept by address rather than by library id: removing a feed in Zotero
// and adding it back gives it a new id and the same address.
const rereadSet = () => new Set(String(safe(() => Zotero.Prefs.get(REREAD_PREF), "") || "")
	.split("\n").map((u) => u.trim().toLowerCase()).filter(Boolean));

const feedAddress = (libraryID) => String(safe(() => Zotero.Feeds.get(libraryID).url, "") || "")
	.trim().toLowerCase();

const rereads = (libraryID) => {
	const a = feedAddress(libraryID);
	return !!a && rereadSet().has(a);
};

function setReread(libraryID, on) {
	const a = feedAddress(libraryID);
	if (!a) return;
	const set = rereadSet();
	if (on) set.add(a);
	else set.delete(a);
	safe(() => Zotero.Prefs.set(REREAD_PREF, [...set].join("\n")));
}

// --- groups ----------------------------------------------------------------
//
// Zotero has no folders for feeds, so these are ours: a name, and the addresses
// of the feeds in it. A feed can be in as many as you like, an address is what
// they are kept by — a feed removed and added back in Zotero is a new library
// id and the same address — and the whole thing is one pref you can edit by
// hand, tab-separated because a feed name can hold anything else.
// Exported for test.js.
function parseGroups(text) {
	return String(text || "").split("\n").map((line) => {
		const bits = line.split("\t").map((x) => x.trim()).filter(Boolean);
		const name = bits.shift();
		// A group with nothing in it is not a group; a name with no group is not
		// either. Both are what a half-finished hand edit looks like.
		return name && bits.length ? { name, urls: bits } : null;
	}).filter(Boolean);
}

function writeGroups(list) {
	return list.filter((g) => g.name && g.urls.length)
		.map((g) => [g.name].concat(g.urls).join("\t")).join("\n");
}

// A name is a line in a pref, so it cannot hold what separates them.
const groupName = (s) => String(s || "").replace(/[\t\n\r]+/g, " ").trim();

const readGroups = () => parseGroups(safe(() => Zotero.Prefs.get(GROUPS_PREF), ""));

// In or out, and which it ended up being. Exported for test.js.
function toggleGroup(list, name, url) {
	const want = groupName(name);
	if (!want || !url) return { list, added: false };
	const g = list.find((x) => x.name.toLowerCase() === want.toLowerCase());
	if (!g) return { list: list.concat([{ name: want, urls: [url] }]), added: true };
	const had = g.urls.includes(url);
	g.urls = had ? g.urls.filter((u) => u !== url) : g.urls.concat([url]);
	// Emptied by taking the last feed out: writeGroups drops it on the way past.
	return { list: list.filter((x) => x.urls.length), added: !had };
}

function setGrouped(name, url) {
	const { list, added } = toggleGroup(readGroups(), name, url);
	safe(() => Zotero.Prefs.set(GROUPS_PREF, writeGroups(list)));
	return added;
}

// A group as the picker shows it: the feeds in it that still exist, and what is
// unread across the lot. A group whose feeds have all gone is not drawn — the
// pref keeps it, in case the feed comes back.
function groupRows() {
	const feeds = safe(() => Zotero.Feeds.getAll(), []) || [];
	const byURL = new Map(feeds.map((f) => [String(f.url || "").trim().toLowerCase(), f]));
	return readGroups().map((g) => {
		const mine = g.urls.map((u) => byURL.get(u)).filter(Boolean);
		if (!mine.length) return null;
		return {
			id: g.name,
			name: g.name + " \u00b7 " + mine.length + (mine.length === 1 ? " feed" : " feeds"),
			group: true,
			libs: mine.map((f) => f.libraryID),
			n: mine.reduce((sum, f) => sum + safe(() => f.unreadCount, 0), 0),
		};
	}).filter(Boolean);
}

const groupLibs = (name) => (groupRows().find((r) => r.id === name) || {}).libs || [];

// Every card in this deck that came from the same feed, reread from the one
// document already fetched. A feed carries only its most recent entries while
// Zotero's copy of it accumulates, so an item the feed has forgotten is left
// exactly as it is and counted — replacing it with nothing would be the worse
// answer to a question nobody asked. Fields are read via SQL first so we neither
// hydrate the whole deck nor trip UnloadedDataException on uncached items; only
// the items whose abstract actually changed are hydrated and saved, in chunks.
async function refetchDeck(doc, libraryID, deckIDs) {
	const by = await fetchFeed(doc, libraryID);
	if (!by || !by.size) return null;
	const byItem = new Map();
	for (const part of chunked(deckIDs, 500)) {
		const sql = "SELECT i.itemID AS id, f.fieldName AS field, v.value AS value "
			+ "FROM items i "
			+ "LEFT JOIN itemData d ON d.itemID = i.itemID AND d.fieldID IN ("
			+ "SELECT fieldID FROM fields WHERE fieldName IN ('url','title','abstractNote')) "
			+ "LEFT JOIN fields f ON f.fieldID = d.fieldID "
			+ "LEFT JOIN itemDataValues v ON v.valueID = d.valueID "
			+ "WHERE i.libraryID = ? AND i.itemID IN ("
			+ part.map((n) => Number(n) | 0).join(",") + ")";
		for (const r of (await Zotero.DB.queryAsync(sql, [libraryID])) || []) {
			let rec = byItem.get(r.id);
			if (!rec) byItem.set(r.id, rec = { url: "", title: "", abstractNote: "" });
			if (r.field) rec[r.field] = r.value || "";
		}
	}
	const updates = new Map();
	let gone = 0;
	for (const [id, rec] of byItem) {
		const entry = indexEntry(by, rec.url, rec.title);
		const body = entry ? entryBody(entry) : "";
		if (!body) { gone++; continue; }
		if (body === rec.abstractNote) continue;
		updates.set(id, body);
	}
	let read = 0;
	if (updates.size) {
		const items = (await Zotero.Items.getAsync([...updates.keys()])) || [];
		if (items.length) {
			await Zotero.Items.loadDataTypes(items, ["itemData"]);
			const fixed = [];
			for (const it of items) {
				if (!it) continue;
				const body = updates.get(it.id);
				if (body === undefined) continue;
				safe(() => it.setField("abstractNote", body));
				fixed.push(it);
			}
			// Chunk transactions so a large reread neither creates one transaction
			// per item nor holds Zotero's SQLite lock for seconds at a time.
			for (const batch of chunked(fixed, SAVE_CHUNK)) {
				await Zotero.DB.executeTransaction(async () => {
					for (const it of batch) await it.save();
				});
			}
			read = fixed.length;
		}
	}
	return { read, gone, seen: byItem.size };
}

// Zotero's own Refresh Feed, from the deck rather than from the collections
// pane: the same updateFeed() the toolbar button calls, so the items arrive the
// way they always do — Zotero's parse, Zotero's dedup, Zotero's read state —
// and the deck is dealt again around them. The feed is the one the card came
// from; with no card to go on, the deck's own scope, and an all-feeds deck at
// its end refreshes them all, which is what "all feeds" means everywhere else.
async function refreshFeeds(scope) {
	const libs = Array.isArray(scope) ? scope : (scope ? [scope] : []);
	const named = libs.map((id) => safe(() => Zotero.Feeds.get(id), null)).filter(Boolean);
	if (named.length) {
		await runPool(named, REFRESH_CONCURRENCY,
			(f) => Promise.resolve(safe(() => f.updateFeed())).catch(oops));
		return true;
	}
	if (libs.length) return false;
	const all = safe(() => Zotero.Feeds.getAll(), []) || [];
	if (!all.length) return false;
	// Bounded concurrency so "All feeds" does not stampede the network or DB,
	// and one feed that is down does not take the rest with it.
	await runPool(all, REFRESH_CONCURRENCY,
		(f) => Promise.resolve(safe(() => f.updateFeed())).catch(oops));
	return true;
}

// Dealt from a feed that is marked, the deck is reread without being asked. It
// runs behind the first card rather than in front of it: the fetch is a network
// round trip, the deck is already usable without it, and only the card on screen
// has to be drawn again. Returns how many cards changed.
async function autoReread(doc, deckIDs) {
	if (!deckIDs.length || !rereadSet().size) return 0;
	const libSet = new Set();
	for (const part of chunked(deckIDs, 500)) {
		const sql = "SELECT DISTINCT libraryID FROM items WHERE itemID IN ("
			+ part.map((n) => Number(n) | 0).join(",") + ")";
		for (const id of (await Zotero.DB.columnQueryAsync(sql)) || []) libSet.add(id);
	}
	const libs = [...libSet].filter(rereads);
	let n = 0;
	for (const lib of libs) {
		const got = await refetchDeck(doc, lib, deckIDs).catch((e) => { oops(e); return null; });
		if (got) n += got.read;
	}
	return n;
}

// Every collection you could file into, flattened depth-first and carrying the
// path that makes it searchable: "Probability / Rough paths".
function flatCollections() {
	const out = [];
	const libs = safe(() => Zotero.Libraries.getAll(), [])
		.filter((l) => l.editable && !l.isFeed);
	for (const lib of libs) {
		const walk = (c, prefix) => {
			const path = prefix ? prefix + " / " + c.name : c.name;
			out.push({ id: c.id, path, _norm: norm(path) });
			for (const kid of safe(() => c.getChildCollections(), [])) walk(kid, path);
		};
		// A library name only earns a place in the path when there are several.
		const root = libs.length > 1 ? lib.name : "";
		for (const c of safe(() => Zotero.Collections.getByLibrary(lib.libraryID), [])) walk(c, root);
	}
	return out;
}

// Every DOI and URL already in the library, keyed the way a feed card is, and
// carrying the collections that copy sits in — those are the collections worth
// offering first when the card turns out to be something you already have. A
// few thousand rows, so it is read once and matched in memory rather than
// queried per card. Note and annotation counts are pre-aggregated once per
// parent item instead of correlated per (item, field, collection) row.
async function loadLibraryKeys() {
	const sql = "SELECT i.itemID AS itemID, v.value AS value, ci.collectionID AS collectionID, "
		+ "COALESCE(nc.notes, 0) AS notes, "
		+ "COALESCE(ac.annots, 0) AS annots "
		+ "FROM itemData d "
		+ "JOIN itemDataValues v ON v.valueID = d.valueID "
		+ "JOIN items i ON i.itemID = d.itemID "
		+ "LEFT JOIN collectionItems ci ON ci.itemID = i.itemID "
		// What the old copy is worth keeping for, if a revision turns up.
		+ "LEFT JOIN ("
		+ "SELECT n.parentItemID AS parentItemID, COUNT(*) AS notes "
		+ "FROM itemNotes n "
		+ "LEFT JOIN deletedItems dn ON dn.itemID = n.itemID "
		+ "WHERE n.parentItemID IS NOT NULL AND dn.itemID IS NULL "
		+ "GROUP BY n.parentItemID"
		+ ") nc ON nc.parentItemID = i.itemID "
		+ "LEFT JOIN ("
		+ "SELECT ia.parentItemID AS parentItemID, COUNT(*) AS annots "
		+ "FROM itemAnnotations an "
		+ "JOIN itemAttachments ia ON ia.itemID = an.parentItemID "
		+ "LEFT JOIN deletedItems da ON da.itemID = an.itemID "
		+ "WHERE ia.parentItemID IS NOT NULL AND da.itemID IS NULL "
		+ "GROUP BY ia.parentItemID"
		+ ") ac ON ac.parentItemID = i.itemID "
		+ "WHERE d.fieldID IN (SELECT fieldID FROM fields WHERE fieldName IN ('DOI','url')) "
		// A PDF attachment carries the paper's own URL in itemData, so without
		// this the attachment wins the key: nothing to hoist (a child item is in
		// no collection) and filing would try to put a collection on the PDF.
		+ "AND i.itemTypeID NOT IN (SELECT itemTypeID FROM itemTypes "
		+ "WHERE typeName IN ('attachment','note','annotation')) "
		+ "AND i.libraryID NOT IN (SELECT libraryID FROM feeds) "
		+ "AND i.itemID NOT IN (SELECT itemID FROM deletedItems)";
	return foldLibraryRows((await Zotero.DB.queryAsync(sql)) || []);
}

// The library copy this card is a second announcement of, if there is one.
function libraryCopy(feedItem) {
	for (const k of refKeys(feedItem.getField("DOI"), feedItem.getField("url"))) {
		const hit = libKeys.get(k);
		if (hit) return hit;
	}
	return null;
}

// Every title in the deck, for the jump box — one query rather than hydrating
// two thousand items to read one field off each, which is the whole reason the
// deck hydrates a window at a time. Read on the first g and not before.
// ponytail: the plain `title` field, so an item type that keeps its title
// somewhere else (a case, a statute) shows as untitled. getFieldIDFromTypeAndBase
// per type if a deck of those ever turns up.
async function loadDeckTitles(want) {
	const out = new Map();
	if (!want.length) return out;
	const sql = "SELECT d.itemID AS id, v.value AS title FROM itemData d "
		+ "JOIN itemDataValues v ON v.valueID = d.valueID "
		+ "WHERE d.fieldID = (SELECT fieldID FROM fields WHERE fieldName = 'title') "
		+ "AND d.itemID IN (" + want.map((n) => Number(n) | 0).join(",") + ")";
	for (const r of (await Zotero.DB.queryAsync(sql)) || []) out.set(r.id, r.title);
	return out;
}

// How many items each collection holds — regular items, nothing in the trash,
// which is what a deck of it would be. One query rather than one per row.
async function collectionCounts() {
	const sql = "SELECT ci.collectionID AS id, COUNT(*) AS n FROM collectionItems ci "
		+ "JOIN items i ON i.itemID = ci.itemID "
		+ "WHERE i.itemTypeID NOT IN (SELECT itemTypeID FROM itemTypes "
		+ "WHERE typeName IN ('attachment','note','annotation')) "
		+ "AND i.itemID NOT IN (SELECT itemID FROM deletedItems) "
		+ "GROUP BY ci.collectionID";
	const rows = (await Zotero.DB.queryAsync(sql)) || [];
	const out = new Map();
	for (const r of rows) out.set(r.id, r.n);
	return out;
}

// Collections you have filed into lately, most recent first — the ones the
// number keys reach.
function recentIDs() {
	const saved = safe(() => JSON.parse(Zotero.Prefs.get(RECENT_PREF) || "[]"), []);
	return (Array.isArray(saved) ? saved : []).filter((id) => Number.isInteger(id))
		.filter((id) => safe(() => !!Zotero.Collections.get(id), false))
		.slice(0, RECENT_MAX);
}

function pushRecent(id) {
	const next = [id].concat(recentIDs().filter((x) => x !== id)).slice(0, RECENT_MAX);
	safe(() => Zotero.Prefs.set(RECENT_PREF, JSON.stringify(next)));
}

async function loadTags() {
	const sql = "SELECT DISTINCT name FROM tags WHERE tagID IN ("
		+ "SELECT tagID FROM itemTags JOIN items USING (itemID) "
		+ "WHERE libraryID NOT IN (SELECT libraryID FROM feeds) "
		+ "AND itemID NOT IN (SELECT itemID FROM deletedItems)) ORDER BY name COLLATE locale";
	return (await Zotero.DB.columnQueryAsync(sql)) || [];
}

// --- actions ---------------------------------------------------------------

// "Discarded" is Zotero's own read flag, so the collections pane agrees with
// what you did here and Zotero's feed cleanup reaps the item on its own clock.
async function discard(item) {
	await item.toggleRead(true);
	pushUndo(undoStack, { id: item.id });
}

// A typed note as Zotero stores it: one paragraph a line, and nothing in the
// text taken for markup. Exported for test.js.
const escapeHTML = (s) =>
	String(s).replace(/[&<>]/g, (c) => ({ "&": "&amp;", "<": "&lt;", ">": "&gt;" }[c]));

// The little inline markup worth having in a note, on text that is already
// escaped. Code spans and maths are lifted out first and put back last, so
// nothing inside them is read as emphasis — `a*b*c` and $a*b*c$ are literal.
//
// Maths is written the way Zotero's own note editor writes it, so a note made
// here opens there with the formula set rather than the dollars showing:
// <span class="math">$…$</span> inline, <pre class="math">$$…$$</pre> alone on
// a line. KaTeX is Zotero's renderer as well as ours.
//
// ponytail: inline only. Lists, headings and tables are a document format, and
// a two-line box is not where you write one.
function inlineNote(esc) {
	const kept = [];
	const park = (html) => "\u0000" + (kept.push(html) - 1) + "\u0000";
	return esc
		.replace(/`([^`\n]+)`/g, (m, code) => park("<code>" + code + "</code>"))
		// The same test the cards use on a feed's dollars, for the same reason:
		// "costs $5 and $10 a year" is a price, not a formula.
		.replace(/\$([^$\n]+)\$/g, (m, tex) =>
			(looksLikeMath(tex) ? park('<span class="math">$' + tex + "$</span>") : m))
		.replace(/\*\*(\S(?:[^*\n]*\S)?)\*\*/g, "<strong>$1</strong>")
		// One star or underscore, and never around whitespace: "a * b" is
		// arithmetic and "snake_case_name" is a name.
		.replace(/\*(\S(?:[^*\n]*\S)?)\*/g, "<em>$1</em>")
		.replace(/(^|[\s(])_(\S(?:[^_\n]*\S)?)_(?=$|[\s.,;:!?)])/g, "$1<em>$2</em>")
		.replace(/\u0000(\d+)\u0000/g, (m, i) => kept[i]);
}

function noteHTML(text) {
	return String(text || "").split(/\n/).map((line) => {
		// A line that is nothing but display maths becomes the block Zotero
		// keeps those in; anything else is a paragraph.
		const block = line.match(/^\s*\$\$([^$]+)\$\$\s*$/);
		return block
			? '<pre class="math">$$' + escapeHTML(block[1]) + "$$</pre>"
			: "<p>" + inlineNote(escapeHTML(line)) + "</p>";
	}).join("");
}

// A local clone, not FeedItem#translate(). translate() loads the page in a
// hidden browser and runs translators — seconds per item, and a progress
// popup — which is exactly the clunkiness this plugin exists to avoid. The
// feed entry already carries title, authors, date, abstract, DOI and URL.
// ponytail: the PDF comes from the find-file resolvers below, but there is
// no web snapshot and no translator-grade metadata. Zotero's own "Add to My
// Library" is still there for the handful that deserve it.
async function keep(feedItem, collectionID, tags, note, dropOld) {
	const collection = Zotero.Collections.get(collectionID);
	// The picker was built from a snapshot; the collection can be gone by now.
	if (!collection) throw new Error("that collection no longer exists");
	const libraryID = collection.libraryID;
	const copy = libraryCopy(feedItem);

	// Zotero.FeedItem#clone saves immediately and hands back a plain summary
	// object, so go to the base implementation: it returns an unsaved item and
	// lets the tags go on before the first write.
	const item = Zotero.Item.prototype.clone.call(feedItem, libraryID);
	item.addToCollection(collectionID);
	for (const t of tags) item.addTag(t);
	await item.saveTx();

	// The PDF, by Zotero's own "Find Available PDF" route: the DOI and the
	// landing page, no hidden browser and no translator run. Deliberately not
	// awaited — the card has already flicked away and the file can land a few
	// seconds later. arXiv abs pages carry a citation_pdf_url, so the URL
	// resolver finds them without a DOI.
	// ponytail: no retry and no progress UI. Failures go to the error console.
	let filePromise = null;
	if (safe(() => Zotero.Libraries.get(libraryID).filesEditable, false)
		&& safe(() => Zotero.Attachments.canFindFileForItem(item), false)) {
		filePromise = Zotero.Attachments.addAvailableFile(item);
		filePromise.catch(oops);
	}

	// The copy you already had, when you said to let it go. Zotero's trash, not
	// erased: it keeps everything it held, undo brings it straight back, and
	// Zotero empties the trash on its own schedule if you never look again.
	// Its notes come across first (see oldFate), so the trash takes only what
	// cannot follow.
	// ponytail: a note cannot change library, so filing into a group library
	// leaves the notes on the old item, in the trash; the flash says so.
	let trashed = null;
	const moved = [];
	if (dropOld && copy) {
		const old = await Zotero.Items.getAsync(copy.id);
		if (old) {
			if (old.libraryID === libraryID) {
				for (const n of await itemNotes(old)) {
					n.parentItemID = item.id;
					await n.saveTx();
					moved.push(n);
				}
			}
			old.deleted = true;
			await old.saveTx();
			trashed = old;
		}
	}

	if (note) {
		const n = new Zotero.Item("note");
		n.libraryID = libraryID;
		n.parentItemID = item.id;
		n.setNote(noteHTML(note));
		await n.saveTx();
	}

	await feedItem.toggleRead(true);
	Zotero.Prefs.set(LAST_PREF, String(collectionID));
	pushRecent(collectionID);

	// The map is loaded once per reload, so keep it current as you file: a
	// cross-listed paper turns up twice in one sitting often enough, and the
	// newest copy is the one a second card should be pointed at.
	const keys = refKeys(item.getField("DOI"), item.getField("url"));
	const entry = { id: item.id, colls: new Set([collectionID]),
		notes: moved.length + (note ? 1 : 0), annots: 0 };
	for (const k of keys) libKeys.set(k, entry);

	// Only this filing knows what it did, so it hands undo the way back.
	pushUndo(undoStack, {
		id: feedItem.id,
		revert: async () => {
			// The download may still be in flight; take it back when it lands.
			if (filePromise) filePromise.then((att) => att && att.eraseTx()).catch(oops);
			// The moved notes go home before the new item is erased, or the
			// erase would take them with it.
			for (const n of moved) {
				n.parentItemID = trashed.id;
				await n.saveTx();
			}
			const it = await Zotero.Items.getAsync(item.id);
			if (it) await it.eraseTx(); // takes the note and the PDF with it
			if (trashed) {
				trashed.deleted = false;
				await trashed.saveTx();
			}
			for (const k of keys) { if (copy) libKeys.set(k, copy); else libKeys.delete(k); }
		},
	});
	return { trashed: !!trashed, moved: moved.length, stayed: trashed && !moved.length
		? copy.notes : 0 };
}

// Zotero paints a handful of tags a colour of their own and puts them ahead of
// the rest. A card that shows tags should show the same ones the same way, so
// "Important" is as red here as it is in the items list.
function tagColor(libraryID, name) {
	return safe(() => Zotero.Tags.getColor(libraryID, name), false) || null;
}

// Coloured first, in Zotero's own order — sort is stable, so everything else
// keeps the order it arrived in.
function orderTags(libraryID, names) {
	const at = (n) => {
		const c = tagColor(libraryID, n);
		return c && Number.isInteger(c.position) ? c.position : 999;
	};
	return names.slice().sort((a, b) => at(a) - at(b));
}

// The colour goes on as a wash rather than a block: these sit in running text
// and beside each other, and a row of solid colour would shout over the card.
function paintTag(node, color) {
	if (!color) return;
	node.style.borderColor = color;
	node.style.background = "color-mix(in srgb, " + color + " 20%, Canvas)";
	node.style.color = "color-mix(in srgb, " + color + " 70%, CanvasText)";
}

// pdf.js, the copy Zotero ships with its reader — loaded into the riffle
// window's own global, not the system one: importESModule loads a module beside
// Zotero's own code, where the built-in prototypes are frozen, and pdf.js
// installs a polyfill on Map.prototype as it loads. A module script in this
// document runs in this window, where they are not.
//
// Which means it belongs to the window, and is kept on it rather than here: a
// closed window takes its global with it, and a module reached for afterwards
// is a live object in a dead compartment — calls into it hang. Riffle, close
// the window, riffle again, and the first page never arrives.
const PDFJS_URL = "resource://zotero/reader/pdf/build/pdf.mjs";

function importPDFJS(w) {
	const doc = w.document;
	return new Promise((resolve, reject) => {
		const timer = w.setTimeout(() => reject(new Error("pdf.js did not load")), 15000);
		w.addEventListener("riffle-pdfjs", () => {
			w.clearTimeout(timer);
			const lib = w._rifflePDFJS;
			if (!lib || typeof lib.getDocument !== "function") {
				return reject(new Error("Zotero's pdf.js is not where it used to be"));
			}
			// Its own worker, from the same place. Without this pdf.js goes
			// looking for one relative to the document, which is about:blank.
			safe(() => {
				lib.GlobalWorkerOptions.workerSrc = PDFJS_URL.replace("pdf.mjs", "pdf.worker.mjs");
			});
			resolve(lib);
		}, { once: true });
		const tag = doc.createElement("script");
		tag.type = "module";
		// A module script cannot hand anything back, so it leaves the module on
		// the window and says when it is there.
		tag.textContent = 'import * as lib from "' + PDFJS_URL + '";'
			+ 'window._rifflePDFJS = lib;'
			+ 'window.dispatchEvent(new Event("riffle-pdfjs"));';
		tag.addEventListener("error", () => {
			w.clearTimeout(timer);
			reject(new Error("pdf.js would not load"));
		}, { once: true });
		(doc.head || doc.documentElement).append(tag);
	});
}

async function loadPDFJS() {
	const w = win;
	if (!w || w.closed) throw new Error("the window is gone");
	if (w._rifflePDFJS) return w._rifflePDFJS;
	// One load per window, however many pages are asked for at once.
	if (!w._rifflePDFJSLoad) {
		w._rifflePDFJSLoad = importPDFJS(w).catch((e) => {
			w._rifflePDFJSLoad = null;
			throw e;
		});
	}
	return w._rifflePDFJSLoad;
}

// The file a card could show a page of, if it has one. getBestAttachment is
// the same choice Zotero makes when you open an item from the items list, and
// it is async, so the answer is remembered and the card redrawn when it lands.
const attachments = new Map(); // itemID → attachment item, or null for none

function attachmentFor(item, redraw) {
	if (attachments.has(item.id)) return attachments.get(item.id);
	if (safe(() => item.isFeedItem, false)) {
		attachments.set(item.id, null);
		return null;
	}
	safe(() => item.getBestAttachment().then((att) => {
		// Only a PDF can be drawn as a page; anything else is opened with o.
		const pdf = att && safe(() => att.attachmentContentType === "application/pdf", false);
		attachments.set(item.id, pdf ? att : null);
		if (pdf && redraw) redraw();
	}).catch(oops));
	return undefined; // not known yet; the card draws without it
}

// --- managing a collection -------------------------------------------------

// The tags the item should end up with, rather than a list to add: a chip you
// took off the panel is a tag taken off the item. Undo restores exactly what
// was there before, types and all — an automatic tag stays automatic.
async function retag(item, wanted) {
	await Zotero.Items.loadDataTypes([item], ["tags"]);
	const before = item.getTags();
	const now = new Set(wanted);
	const gone = before.filter((t) => !now.has(t.tag));
	const fresh = wanted.filter((t) => !before.some((b) => b.tag === t));
	if (!gone.length && !fresh.length) return null;
	for (const t of gone) item.removeTag(t.tag);
	for (const t of fresh) item.addTag(t);
	await item.saveTx();
	return async () => {
		await Zotero.Items.loadDataTypes([item], ["tags"]);
		item.setTags(before);
		await item.saveTx();
	};
}

// A note of your own on an item you already own.
// The notes an item already has, in the order Zotero's own item pane lists
// them. getNotes() reads the child items and getNote() the text, and neither is
// loaded by getAsync — a card carries primary data and nothing else.
async function itemNotes(item) {
	await Zotero.Items.loadDataTypes([item], ["childItems"]);
	const notes = await Zotero.Items.getAsync(safe(() => item.getNotes(), []));
	if (notes.length) await Zotero.Items.loadDataTypes(notes, ["itemData", "note"]);
	return notes;
}

async function addNote(item, note) {
	const n = new Zotero.Item("note");
	n.libraryID = item.libraryID;
	n.parentItemID = item.id;
	n.setNote(noteHTML(note));
	await n.saveTx();
	return async () => { await safe(() => n.eraseTx(), null); };
}

// Out of the collection you are riffling and into another one. The item itself
// is untouched: a collection is a place it sits, not a copy of it.
async function moveTo(item, fromID, toID) {
	await Zotero.Items.loadDataTypes([item], ["collections"]);
	if (toID === fromID) return () => Promise.resolve();
	item.addToCollection(toID);
	if (fromID) item.removeFromCollection(fromID);
	await item.saveTx();
	return async () => {
		await Zotero.Items.loadDataTypes([item], ["collections"]);
		item.removeFromCollection(toID);
		if (fromID) item.addToCollection(fromID);
		await item.saveTx();
	};
}

// Zotero's trash, never erased: everything the item holds goes with it and
// comes back whole, and Zotero empties the trash on its own schedule.
async function trashItem(item) {
	item.deleted = true;
	await item.saveTx();
	return async () => {
		item.deleted = false;
		await item.saveTx();
	};
}

// One key on a keyboard-driven interface is one item gone from view, and at
// riffling speed a mis-hit is a matter of when, not if.
async function undo() {
	const last = undoStack.pop();
	if (!last) return null;
	if (last.revert) await last.revert();
	const feedItem = await Zotero.Items.getAsync(last.id);
	if (feedItem && safe(() => feedItem.isFeedItem, false)) {
		await feedItem.toggleRead(false);
		// getAsync alone carries primary data. Caching that as-is meant the card
		// undo stepped back to threw in getField() — the same trap as hydrate's.
		await Zotero.Items.loadDataTypes([feedItem], ["itemData", "creators", "tags"]);
		cache.set(feedItem.id, feedItem);
	}
	return last;
}

// --- window ----------------------------------------------------------------

const CSS = `
/* The page is built from system colours, and they only follow the app's theme
 * when the document says it handles both. Zotero's own HTML views do the same. */
:root { color-scheme: light dark; }
* { box-sizing: border-box; }

/* Every size below is in rem, and the rem is set from JS: Zotero's own font-size
 * setting times whatever you have nudged it to with +/-. So one number scales
 * the card, the maths and the chrome together. */
body { margin:0; height:100vh; display:flex; flex-direction:column; overflow:hidden;
	font:1rem/1.5 system-ui, -apple-system, "Segoe UI", sans-serif;
	background:Canvas; color:CanvasText; }

/* Two faces, deliberately. The chrome is the system UI font because it is UI.
 * The title and description are set in a serif — it is what long-form reading
 * wants, and it sits with KaTeX's Computer Modern rather than against it: a
 * sans body beside serif formulas reads as two documents stapled together. */
.card h1, .abs { font-family:"Iowan Old Style", Charter, "Palatino Linotype",
	Palatino, Georgia, "Times New Roman", serif; }

.head { position:relative; display:flex; align-items:baseline; gap:.7rem;
	padding:.6rem 1.1rem;
	border-bottom:1px solid color-mix(in srgb, GrayText 35%, Canvas); }
/* The feed name is the scope control. Same colour as before — only a hit area
 * and a hover tint mark it as something you can press. */
.head .feed { font-size:.8rem; color:GrayText; overflow:hidden;
	text-overflow:ellipsis; white-space:nowrap; cursor:pointer;
	padding:.15em .4em; margin:-.15em -.4em; border-radius:4px;
	transition:background .12s; }
.head .feed:hover { background:color-mix(in srgb, GrayText 20%, Canvas); }
.head .feed::after { content:" ▾"; opacity:.65; }
/* The done screen clears the name; without this its caret hangs there alone. */
.head .feed:empty { padding:0; }
.head .feed:empty::after { content:none; }

/* Anchored under the feed name, and reuses .drop for the list itself. */
.feedpick { position:absolute; top:calc(100% + .3rem); left:.75rem; z-index:20;
	width:min(26rem, 78vw); padding:.4rem; background:Canvas; border-radius:7px;
	border:1px solid color-mix(in srgb, GrayText 45%, Canvas);
	box-shadow:0 6px 22px rgba(0,0,0,.3); }
.feedpick input { width:100%; box-sizing:border-box;
	font:.88rem/1.45 system-ui, -apple-system, sans-serif;
	background:Canvas; color:CanvasText; padding:.25rem .5rem; border-radius:5px;
	border:1px solid color-mix(in srgb, GrayText 45%, Canvas); }
.feedpick input:focus { outline:none; border-color:Highlight;
	box-shadow:0 0 0 2px color-mix(in srgb, Highlight 30%, transparent); }
/* Inside the popup the list is just a list: no second border or shadow, and it
 * drops downward rather than up like the filing panel's. */
.feedpick .drop { position:static; margin-top:.35rem; max-height:42vh;
	border:none; box-shadow:none; border-radius:4px; }
/* Rows carrying a trailing figure — an unread count, or a number-key hint. */
.drop div { display:flex; align-items:baseline; gap:.6rem; }
.drop div span { flex:1; min-width:0; overflow:hidden; text-overflow:ellipsis; }
.drop b { font-weight:400; font-size:.78em; color:GrayText;
	font-variant-numeric:tabular-nums;
	/* An unread count is three characters; the copy menu's preview of what it
	 * would put in the clipboard is a line of prose. Half the row, then ellipsis
	 * — the name on the left is what you are picking by. */
	max-width:55%; overflow:hidden; text-overflow:ellipsis; white-space:nowrap; }
.drop div.on b { color:HighlightText; }
.head .count { margin-left:auto; font-size:.74rem; color:GrayText;
	white-space:nowrap; font-variant-numeric:tabular-nums; }

.card { flex:1; min-height:0; overflow-y:auto;
	padding:2rem ${CARD_PAD_REM}rem 2.8rem; }
/* A measure, not the window width: past about 75 characters the eye loses the
 * start of the next line. rem, not em — em would resolve against each element's
 * own size, handing the 1.5rem title a column half again as wide as the prose
 * under it. */
/* Centred, so a window widened past the column reads as a deliberate reading
 * measure rather than text hugging the left edge. At the default size the
 * window is the column, so this changes nothing until you resize. */
.card > * { max-width:${MEASURE_REM}rem; margin-inline:auto; }

.card h1 { font-size:1.5rem; line-height:1.25; margin:0 auto .55rem; font-weight:600;
	letter-spacing:-.011em; text-wrap:balance; }

.meta { display:flex; flex-wrap:wrap; align-items:center; gap:.35rem .7rem;
	margin-bottom:1.45rem; }
.meta .who { font-size:.86rem; color:color-mix(in srgb, CanvasText 78%, Canvas); }
.meta .when { font-size:.8rem; color:GrayText; font-variant-numeric:tabular-nums; }
.badge { font-size:.66rem; letter-spacing:.05em; text-transform:uppercase;
	padding:.1em .55em; border-radius:1em; color:GrayText;
	border:1px solid color-mix(in srgb, GrayText 45%, Canvas); }
.badge.replace { border-color:color-mix(in srgb, Highlight 55%, Canvas);
	color:color-mix(in srgb, Highlight 75%, CanvasText); }
.badge.have { border-color:color-mix(in srgb, Highlight 60%, Canvas);
	background:color-mix(in srgb, Highlight 16%, Canvas);
	color:color-mix(in srgb, Highlight 80%, CanvasText); }

/* Whatever tags the feed itself supplied. Scoped to the row: KaTeX gives an
 * equation number the class "tag" too, and a bare .tag rule dressed those up as
 * chips — a bordered pill sitting on top of the formula it numbers. */
.tags { display:flex; flex-wrap:wrap; gap:.3rem; margin:-.9rem auto 1.45rem; }
.tags .tag { font-size:.72rem; padding:.1em .5em; border-radius:1em; color:GrayText;
	background:color-mix(in srgb, GrayText 13%, Canvas);
	border:1px solid color-mix(in srgb, GrayText 28%, Canvas); }

/* Hyphenation earns its place at this measure: it takes the worst of the rag
 * out of a column this narrow. The limits keep it off short words. */
.abs { font-size:1rem; line-height:1.62; overflow-wrap:break-word;
	hyphens:auto; hyphenate-limit-chars:7 3 3; text-wrap:pretty; }
.abs.empty { color:GrayText; font-style:italic; }
/* The sanitizer hands back whatever the feed sent, so style the whole range of
 * ordinary prose markup rather than a private whitelist. */
.abs p, .abs ul, .abs ol, .abs blockquote, .abs pre, .abs table { margin:0 0 .85em; }
.abs > :last-child { margin-bottom:0; }
.abs h1, .abs h2, .abs h3, .abs h4, .abs h5, .abs h6 {
	font-size:1.02em; font-weight:600; margin:1.5em 0 .4em; line-height:1.3;
	letter-spacing:0; }
.abs blockquote { padding:.15em 0 .15em .9em; border-left:2px solid
	color-mix(in srgb, GrayText 45%, Canvas);
	color:color-mix(in srgb, CanvasText 72%, Canvas); }
.abs ul, .abs ol { padding-left:1.4em; }
.abs li { margin:.2em 0; }
.abs li > p { margin:0; }
.abs code, .abs kbd, .abs samp { font:.85em/1.4 ui-monospace, monospace;
	padding:.1em .3em; border-radius:3px;
	background:color-mix(in srgb, GrayText 18%, Canvas); }
.abs pre { padding:.6em .8em; border-radius:6px; overflow-x:auto;
	background:color-mix(in srgb, GrayText 14%, Canvas); }
.abs pre code { background:none; padding:0; }
.abs hr { border:none; margin:1.4em 0;
	border-top:1px solid color-mix(in srgb, GrayText 35%, Canvas); }
.abs table { border-collapse:collapse; font-size:.9em; display:block; overflow-x:auto; }
.abs th, .abs td { padding:.2em .5em; text-align:left;
	border:1px solid color-mix(in srgb, GrayText 35%, Canvas); }
.abs a { color:color-mix(in srgb, Highlight 72%, CanvasText); cursor:pointer;
	text-decoration:underline; text-underline-offset:.16em;
	text-decoration-thickness:from-font; }
.abs a:hover { color:Highlight; }
.abs sub, .abs sup { line-height:0; }

/* KaTeX ships its own stylesheet and it is linked after this one, so these have
 * to out-specify it rather than merely follow it. Its default 1.21em is tuned
 * for Computer Modern beside a sans body; against a serif with a larger
 * x-height that reads oversized, hence the smaller step. */
.abs .katex, .card h1 .katex { font-size:1.08em; }
/* A long equation scrolls in its own strip rather than widening the card. */
.abs .katex-display { margin:1em 0; overflow-x:auto; overflow-y:hidden;
	padding:.15em 0; }
/* Numbered: the number keeps its own column at the right margin — where a
 * paper puts it — and the maths scrolls inside what is left, so the two can
 * never collide however wide the equation is. liftTag() moved it out here. */
.abs .katex-display.tagged { display:flex; align-items:center; gap:1.2em;
	overflow:visible; }
.abs .katex-display.tagged > .katex { flex:1; min-width:0;
	overflow-x:auto; overflow-y:hidden; }
.abs .katex-display.tagged > .tag { flex:none; color:GrayText; }
.abs .katex-display.tagged > .tag.spacer { visibility:hidden; }
/* KaTeX marks what it could not parse with inline red; !important is what it
 * takes to override that. Muted rather than alarming: a feed's LaTeX is often
 * half-broken, and the source is still readable underneath. */
.katex-error { color:color-mix(in srgb, CanvasText 60%, Canvas) !important;
	border-bottom:1px dotted color-mix(in srgb, CanvasText 40%, Canvas);
	font-family:ui-monospace, monospace; font-size:.92em; }

.warn { margin-top:1.4rem; font-size:.78rem; overflow-wrap:anywhere;
	padding:.4rem .6rem; border-radius:5px;
	color:color-mix(in srgb, CanvasText 70%, Canvas);
	background:color-mix(in srgb, GrayText 14%, Canvas);
	border-left:2px solid color-mix(in srgb, GrayText 50%, Canvas); }
.url { display:block; margin-top:1.7rem; font-size:.78rem; color:GrayText;
	overflow-wrap:anywhere; text-decoration:none; cursor:pointer; }
.url:hover { color:color-mix(in srgb, Highlight 72%, CanvasText);
	text-decoration:underline; text-underline-offset:.16em; }

/* Entry: the new card arrives from the side you are travelling towards —
 * forward from the right, undo from the left. (These names used to be the wrong
 * way round: "from-left" ran the keyframe that enters from the right.) */
@keyframes inFromRight { from { opacity:0; transform:translateX(26px); } }
@keyframes inFromLeft  { from { opacity:0; transform:translateX(-26px); } }
.card.from-right { animation:inFromRight .13s ease-out; }
.card.from-left  { animation:inFromLeft .13s ease-out; }

/* Exit: the card you acted on leaves the way you sent it. A clone, so render()
 * goes on replacing the live card wholesale with no transition bookkeeping. */
/* Opaque, or the card underneath shows straight through the one leaving and
 * you read two abstracts at once. */
.ghost { position:fixed; z-index:5; pointer-events:none; overflow:hidden;
	background:Canvas; }
/* No fade. Fading it would dim its background too, so for the whole trip you
 * would be reading the outgoing abstract through the incoming one. Opaque and
 * travelling clear of the frame, it wipes away and reveals the next card. */
@keyframes outLeft  { to { transform:translateX(-105%); } }
@keyframes outRight { to { transform:translateX(105%); } }
.ghost.out-left  { animation:outLeft .18s cubic-bezier(.35,0,.9,1) forwards; }
.ghost.out-right { animation:outRight .18s cubic-bezier(.35,0,.9,1) forwards; }

/* The file's first page, in the space the description would have had, drawn
 * onto a canvas by the pdf.js Zotero ships with its reader. */
.preview { position:relative; margin-top:.4rem; min-height:12rem;
	border-radius:6px; overflow:hidden; background:Canvas;
	border:1px solid color-mix(in srgb, GrayText 30%, Canvas); }
.preview canvas { display:block; width:100%; height:auto; opacity:0;
	transition:opacity .12s ease-out; }
/* Only once there is something on it: a blank white rectangle in the middle of
 * a card is worse than the line it replaced. */
.preview.ready canvas { opacity:1; }
.preview .abs.empty { position:absolute; inset:0; display:flex;
	align-items:center; justify-content:center; margin:0; }
.preview.ready .abs.empty { display:none; }
/* Whatever went wrong is written in the box itself, so it wraps. */
.preview .abs.empty { padding:0 2rem; text-align:center; }

/* 3. A long description that continues past the fold says so, instead of
 * looking exactly like one that has ended. */
.card.more { mask-image:linear-gradient(to bottom, #000 calc(100% - 2.6rem), transparent); }
@media (prefers-reduced-motion:reduce) {
	.card, .ghost { animation:none !important; }
	.ghost { display:none; }
}

.done { flex:1; display:flex; flex-direction:column; align-items:center; justify-content:center;
	gap:8px; color:GrayText; }
.done .big { font-size:2.2rem; }
.done .next { margin-top:1.6rem; width:min(22rem, 80%); }
.done .nextlabel { font-size:.72rem; letter-spacing:.05em; text-transform:uppercase;
	color:GrayText; margin-bottom:.35rem; text-align:left; }
/* The list is the same one the feed picker shows, without the popup around it. */
/* The finish summary: figures first, then the way to be rid of them. Both are
 * quieter than anything else on the screen — you came here to be finished. */
.sum { margin-top:1.4rem; display:flex; flex-direction:column; align-items:center;
	gap:.3rem; }
.sum .figures { font-size:.82rem; color:GrayText; font-variant-numeric:tabular-nums; }
.quiet { border:none; background:none; cursor:pointer; font:inherit;
	font-size:.72rem; padding:.1rem .3rem; border-radius:4px;
	color:color-mix(in srgb, GrayText 55%, Canvas); }
.quiet:hover { color:GrayText; background:color-mix(in srgb, GrayText 12%, Canvas); }
/* The offer inside a warning: its own line, and a border, since a sentence with
   a button in it reads as a sentence until the button looks like one. */
.warn .acts { display:flex; gap:.35rem; margin:.45rem 0 .1rem; flex-wrap:wrap; }
.warn .act { padding:.2rem .5rem;
	border:1px solid color-mix(in srgb, GrayText 45%, Canvas); }
.asks { display:flex; gap:.2rem; }
/* The note field: a line on the same page as the figures it belongs to, and as
 * quiet as they are until you are actually in it. */
.sum input.note { width:min(22rem, 80vw); box-sizing:border-box; text-align:center;
	font:.82rem/1.5 system-ui, -apple-system, sans-serif;
	background:Canvas; color:CanvasText; padding:.25rem .5rem; border-radius:5px;
	border:1px solid color-mix(in srgb, GrayText 30%, Canvas); }
.sum input.note:focus { outline:none; border-color:Highlight; text-align:left;
	box-shadow:0 0 0 2px color-mix(in srgb, Highlight 30%, transparent); }
/* The message around it is grey because it is a message. This is a list you
 * pick from with the arrows, the same one the feed picker shows, so it reads in
 * ordinary text rather than looking switched off. */
.done .drop { position:static; max-height:none; box-shadow:none; color:CanvasText;
	border:1px solid color-mix(in srgb, GrayText 35%, Canvas); }

.bar { border-top:1px solid color-mix(in srgb, GrayText 35%, Canvas);
	padding:.5rem 1.1rem; display:flex; flex-wrap:wrap; gap:.35rem .65rem;
	font-size:.75rem; color:GrayText; }
.bar kbd, .sheet kbd { font:.72rem ui-monospace, monospace; padding:.05em .4em;
	border-radius:4px;
	border:1px solid color-mix(in srgb, GrayText 45%, Canvas);
	background:color-mix(in srgb, GrayText 14%, Canvas); color:CanvasText; }
/* A hint that names a key you can also click. The key itself lights up, so a
 * "+ / −" pair still reads as two buttons rather than one. */
.bar .hit, .sheet .hit { cursor:pointer; }
.bar .hit:hover, .sheet .hit:hover { color:CanvasText; }
.bar .hit:hover > kbd, .bar kbd.hit:hover,
.sheet .hit:hover > kbd, .sheet kbd.hit:hover {
	border-color:color-mix(in srgb, Highlight 60%, Canvas);
	background:color-mix(in srgb, Highlight 22%, Canvas); }

/* Help and settings. Anchored where the feed picker is because it is the same
 * kind of thing — a panel you pull down from the header — but the full width
 * of it, since a key list in one column is a scroll rather than a glance. */
.sheet { position:absolute; top:calc(100% + .3rem); left:.75rem; right:.75rem;
	z-index:20; max-height:min(32rem, 76vh); overflow-y:auto;
	padding:.75rem .9rem .85rem; background:Canvas; border-radius:7px;
	border:1px solid color-mix(in srgb, GrayText 45%, Canvas);
	box-shadow:0 6px 22px rgba(0,0,0,.3);
	font-size:.75rem; color:GrayText; }
.sheet:focus { outline:none; }
.sheet h2 { font-size:.68rem; letter-spacing:.05em; text-transform:uppercase;
	font-weight:600; color:GrayText; margin:0 0 .5rem; }
.sheet .keys + h2 { margin-top:1.1rem; }
/* As many columns as fit, so the same list reads at any window width. */
.sheet .keys { display:grid; gap:.4rem .9rem;
	grid-template-columns:repeat(auto-fill, minmax(11rem, 1fr)); }
.sheet .sets { display:flex; flex-direction:column; }
.sheet .srow { display:flex; align-items:baseline; gap:.6rem; padding:.1rem 0; }
.sheet .srow span { flex:1; min-width:0; }
.sheet .srow .quiet { font-variant-numeric:tabular-nums; }

/* The filing panel replaces the hint bar rather than floating over the card:
 * you keep reading the description while you decide where it goes. */
.file { border-top:1px solid color-mix(in srgb, Highlight 55%, Canvas);
	background:color-mix(in srgb, Highlight 8%, Canvas); padding:.65rem 1.1rem .6rem; }
/* The question about the old copy: a list you answer, not a popup that hangs
 * over the row above it. */
.ask .drop { position:static; margin:.45rem 0 0 3.8rem; max-height:none;
	box-shadow:none; }
.ask:focus { outline:none; }
/* Said where the filing happens, not only on the card. */
.file .dupe { font-size:.74rem; margin:.4rem 0 0 3.8rem;
	color:color-mix(in srgb, Highlight 80%, CanvasText); }
.row { display:flex; align-items:center; gap:.6rem; margin-bottom:.45rem;
	position:relative; }
.row:last-of-type { margin-bottom:0; }
.row > label { font-size:.72rem; color:GrayText; width:3.2rem; flex:none;
	text-align:right; }
.row input, .row textarea { flex:1; min-width:0;
	font:.88rem/1.45 system-ui, -apple-system, sans-serif;
	background:Canvas; color:CanvasText; padding:.25rem .5rem; border-radius:5px;
	border:1px solid color-mix(in srgb, GrayText 45%, Canvas); }
.row textarea { resize:vertical; min-height:3rem; }
/* The notes already on the item: one at a time, read-only, with the box you
 * would write a new one in taking the place of the last. */
.row .notes { flex:1; min-width:0; display:flex; flex-direction:column; gap:.3rem; }
.notehead { font-size:.72rem; color:GrayText; font-variant-numeric:tabular-nums; }
.notebody { max-height:9rem; overflow:auto; font-size:.85rem; line-height:1.45;
	background:Canvas; color:CanvasText; padding:.3rem .5rem; border-radius:5px;
	border:1px solid color-mix(in srgb, GrayText 45%, Canvas); }
.notebody:focus { outline:none; border-color:Highlight;
	box-shadow:0 0 0 2px color-mix(in srgb, Highlight 30%, transparent); }
.notebody .empty { color:GrayText; font-style:italic; }
.notebody > :first-child { margin-top:0; }
.notebody > :last-child { margin-bottom:0; }
.row input:focus, .row textarea:focus { outline:none; border-color:Highlight;
	box-shadow:0 0 0 2px color-mix(in srgb, Highlight 30%, transparent); }

.drop { position:absolute; bottom:calc(100% + .3rem); left:3.8rem; right:0; z-index:9;
	max-height:44vh; overflow:auto; background:Canvas; border-radius:6px;
	border:1px solid color-mix(in srgb, GrayText 45%, Canvas);
	box-shadow:0 -6px 20px rgba(0,0,0,.28); }
.drop div { padding:.22rem .55rem; cursor:pointer; overflow:hidden;
	text-overflow:ellipsis; white-space:nowrap; font-size:.88rem; }
.drop div.on { background:Highlight; color:HighlightText; }
.drop .none { color:GrayText; font-style:italic; cursor:default; }

/* One control that happens to contain chips: they flow with the box you type
 * in and wrap onto a new line together, and the box keeps a usable width by
 * dropping to a line of its own rather than being squeezed to nothing. */
.row .field { flex:1; min-width:0; display:flex; flex-wrap:wrap;
	align-items:center; gap:.25rem; padding:.18rem .25rem; border-radius:5px;
	background:Canvas; border:1px solid color-mix(in srgb, GrayText 45%, Canvas); }
.row .field:focus-within { border-color:Highlight;
	box-shadow:0 0 0 2px color-mix(in srgb, Highlight 30%, transparent); }
.row .field input { flex:1 1 9rem; min-width:9rem; border:none; background:none;
	padding:.07rem .25rem; }
.row .field input:focus { outline:none; border:none; box-shadow:none; }
.chip { font-size:.75rem; padding:.05em .25em .05em .5em; border-radius:1em;
	display:flex; align-items:center; gap:.15em;
	background:color-mix(in srgb, Highlight 22%, Canvas);
	border:1px solid color-mix(in srgb, Highlight 45%, Canvas); }
.chip button { border:none; background:none; cursor:pointer; color:inherit;
	font-size:.9rem; line-height:1; padding:0 .2em; opacity:.7; }
.chip button:hover { opacity:1; }
/* Armed by Backspace: the next one takes it off. */
.chip.on { background:Highlight; border-color:Highlight; color:HighlightText; }

.flash { position:fixed; left:50%; bottom:4.6rem; transform:translateX(-50%);
	z-index:20; font-size:.8rem; padding:.35rem .9rem; border-radius:1em;
	pointer-events:none; font-variant-numeric:tabular-nums;
	background:color-mix(in srgb, CanvasText 82%, Canvas); color:Canvas;
	animation:fade 1.5s ease-out forwards; }
@keyframes fade { 0%,64% { opacity:1; } 100% { opacity:0; } }
`;

function el(doc, tag, cls, text) {
	const n = doc.createElement(tag);
	if (cls) n.className = cls;
	if (text != null) n.textContent = text;
	return n;
}

// Text with its inline math rendered: a fragment of text nodes and sup/sub
// elements. Built node by node — nothing here goes near innerHTML.
function mathFragment(doc, text) {
	const frag = doc.createDocumentFragment();
	for (const run of splitMath(sourceText(doc, text))) {
		// An over-long "math" run means an unbalanced delimiter, usually in an
		// abstract the importer already mangled. Rendering it as math nests the
		// rest of the paragraph inside a subscript, where MathML's scriptlevel
		// shrinks it to unreadable. Falling back to text is the honest failure.
		if (run.math && fitsAsMath(run.text)) mathInto(doc, frag, run.text, run.display);
		// text-mode accents and escapes, and the same dashes and quotes the
		// prose gets: "Ornstein--Uhlenbeck" is an en dash in a title too.
		else frag.append(typography(deLatex(run.text)));
	}
	return frag;
}

// Same, as a fresh element. Titles only — the abstract goes through
// abstractNode() below, which gives it real block structure.
function mathEl(doc, tag, cls, text) {
	const node = el(doc, tag, cls);
	node.append(mathFragment(doc, text));
	return node;
}

// --- the description -------------------------------------------------------

// The abstract is what you actually read on a card, so it gets built as real
// structure rather than one pre-wrapped blob: paragraphs, quotes and lists as
// elements, prose typeset as prose, and formulas as MathML.

// TeX ligatures and quotes are still in the source; a reader should not show
// them raw. Runs of whitespace go too — blocks carry the structure now, so the
// source's line wrapping is noise.
function typography(s) {
	return (s || "")
		.replace(/---/g, "—")
		.replace(/--/g, "–")
		.replace(/``/g, "“")
		.replace(/''/g, "”")
		// An orphaned TeX delimiter is litter — nobody writes "\[" in prose. A
		// stray "$" is left alone: it is far more often a currency sign.
		.replace(/\\[[\]()]/g, "")
		.replace(/[ \t ]{2,}/g, " ");
}

// arXiv sends one plain-text blob; a blank line is the only paragraph signal
// it ever gives.
function paragraphs(text) {
	return String(text || "").split(/\n\s*\n/).map((p) => p.trim()).filter(Boolean);
}

// Text with its formulas typeset, appended into `parent`.
// A bare address in prose. Feeds that send plain text — arXiv, zbMATH, a mailing
// list digest — write their links as characters, and on a card that is a link
// you cannot follow and would have to retype. Split rather than replaced, for
// two reasons: typography() turns a "--" inside a URL into an en dash, and the
// full stop that ends the sentence is not part of the address.
// An identifier is an address as much as a URL is: a paper that cites
// "arXiv:2501.01234" or "doi:10.1007/s00440-024-01262-8" is one click away
// through the resolver everyone uses for it.
// ponytail: doi.org and arxiv.org, not a resolver setting. "10." followed by
// four digits and a slash is a DOI in prose often enough to take it as one.
// Exported for test.js.
const linkHref = (raw) => {
	if (/^https?:\/\//i.test(raw)) return raw;
	if (/^www\./i.test(raw)) return "https://" + raw;
	if (/^arxiv:/i.test(raw)) return "https://arxiv.org/abs/" + raw.replace(/^arxiv:\s*/i, "");
	return "https://doi.org/" + raw.replace(/^doi:\s*/i, "");
};

function splitLinks(s) {
	const text = String(s || "");
	const re = new RegExp([
		/(?:https?:\/\/|www\.)[^\s<>"'\u201c\u201d]+/,          // an address as written
		/(?:doi:\s*)?10\.\d{4,9}\/[^\s<>"'\u201c\u201d]+/,       // a DOI, labelled or bare
		/arXiv:\s*(?:\d{4}\.\d{4,5}(?:v\d+)?|[a-z][a-z-]*(?:\.[A-Za-z]{2})?\/\d{7}(?:v\d+)?)/,
	].map((r) => r.source).join("|"), "gi");
	const out = [];
	let at = 0;
	for (let m; (m = re.exec(text));) {
		// Sentence punctuation clinging to the end of an address, and a closing
		// bracket the address was written inside of.
		const raw = m[0].replace(/[.,;:!?'"\u2019\u201d)\]}]+$/, "");
		if (!raw) continue;
		if (m.index > at) out.push({ text: text.slice(at, m.index) });
		out.push({ text: raw, href: linkHref(raw) });
		at = m.index + raw.length;
		re.lastIndex = at;
	}
	if (at < text.length) out.push({ text: text.slice(at) });
	return out;
}

function inlineInto(doc, parent, text, batch) {
	for (const run of splitMath(text)) {
		// An over-long "math" run means an unbalanced delimiter, usually in an
		// abstract the importer already mangled. Rendering it as math nests the
		// rest of the paragraph inside a subscript, where MathML's scriptlevel
		// shrinks it to unreadable. Falling back to prose is the honest failure.
		if (run.math && fitsAsMath(run.text)) {
			if (batch && batch.count >= MATH_SYNC_CAP) {
				// Past the synchronous budget: park a readable fallback span and
				// let flushMath() upgrade it across animation frames.
				const stub = el(doc, "span", "math-pending", typography(deLatex(run.text)));
				parent.append(stub);
				batch.deferred.push({ node: stub, tex: run.text, display: run.display });
			}
			else {
				if (batch) batch.count++;
				mathInto(doc, parent, run.text, run.display);
			}
		}
		else {
			for (const bit of splitLinks(run.text)) {
				// The address goes in as it was written: it is not prose, and the
				// dashes and quotes in it are its own.
				if (!bit.href) { parent.append(typography(deLatex(bit.text))); continue; }
				const a = el(doc, "a", null, bit.text);
				a.href = bit.href;
				parent.append(a);
			}
		}
	}
}

// Upgrade deferred formulas across animation frames within a ~10ms budget per
// frame. Never holds a `doc` across frames — reads `ownerDocument` from each
// live placeholder node and bails the moment the card or note moves on.
function flushMath(w, host, deferred, isAlive, onSlice) {
	if (!deferred.length || !w || w.closed || !w.requestAnimationFrame) return;
	let i = 0;
	const step = () => {
		if (i >= deferred.length || !win || win.closed || w.closed || !host.isConnected) return;
		if (isAlive && !isAlive()) return;
		const until = Date.now() + MATH_FRAME_MS;
		while (i < deferred.length) {
			const job = deferred[i++];
			if (!job.node.isConnected) continue;
			const d = job.node.ownerDocument;
			if (!d) return;
			const frag = d.createDocumentFragment();
			mathInto(d, frag, job.tex, job.display);
			job.node.replaceWith(frag);
			if (Date.now() >= until) break;
		}
		if (onSlice) safe(onSlice);
		if (i < deferred.length) safe(() => w.requestAnimationFrame(step));
	};
	safe(() => w.requestAnimationFrame(step));
}

// Feeds that really send HTML get it rendered, not flattened — but a feed is
// untrusted input, so it goes through Gecko's own sanitizer rather than
// anything hand-written here. nsIParserUtils is the same service Zotero uses to
// handle untrusted note and annotation HTML.
//
// Dropping media is deliberate as well as safe: a remote <img> in an RSS item is
// as often a tracking pixel as a picture, and this window should not be phoning
// home for every card you flick past.
function sanitizedFragment(doc, raw, baseURL) {
	// All of it inside safe(): if the service is ever missing the card falls back
	// to the plain-text path instead of failing to draw at all.
	return safe(() => {
		const { classes: Cc, interfaces: Ci } = Components;
		const PU = Ci.nsIParserUtils;
		const flags = PU.SanitizerDropForms | PU.SanitizerDropMedia
			| PU.SanitizerDropNonCSSPresentation;
		// No SanitizerAllowStyle: the card keeps its own typography, and a feed
		// does not get to restyle it.
		const base = baseURL ? safe(() => Services.io.newURI(baseURL), null) : null;
		return Cc["@mozilla.org/parserutils;1"].getService(PU)
			.parseFragment(String(raw || ""), flags, false, base, doc.documentElement);
	}, null);
}

// Block elements are the tell that a feed really sent HTML; a "<" that came out
// of a formula never produces one.
const BLOCKS = "p, div, blockquote, ul, ol, li, pre, h1, h2, h3, h4, h5, h6, table";

// A block element is the tell only where the parse that found it was reading
// markup. "$1<p<\infty$" makes the HTML parser a <p> element too, with the rest
// of the sentence swallowed as its attributes — so rendering that fragment
// reopens the exact wound the importer inflicts, and does it to an abstract we
// may have just gone to the feed to rescue. Real markup says so in ways a
// mangled formula cannot: a closing tag, an attribute with a quoted value, or a
// block element written bare. Exported for test.js.
const looksMarkup = (raw) => {
	const s = String(raw || "");
	return /<\/[a-zA-Z][^\s>]*\s*>/.test(s)
		|| /<[a-zA-Z][^\s>]*\s[^<>]*=\s*["'][^"']*["']/.test(s)
		|| /<(?:p|div|ul|ol|li|blockquote|pre|h[1-6]|br)\s*\/?>/i.test(s);
};

// Nor does a formula produce a link with an address in it. Blogs that ship the
// excerpt as one unwrapped paragraph and a "Continue reading" link — WordPress's
// default, so a good half of the maths blogs — have no block element in them at
// all, and were being read as prose an importer had mangled: unparse() then put
// the markup back as visible text, "<a href=… class=more-link>" and all.
// ponytail: an inline-only <em> with no link still flattens. Telling one from
// "$a<em$" needs more than a selector, and it costs a word's emphasis, not a
// paragraph of tags.
const REAL_HTML = BLOCKS + ", a[href]";

// Text a site hides with CSS for the sake of a screen reader — WordPress puts
// the post's own title in one, after "Continue reading". The card drops the
// feed's styles, so left in it reads as the title said twice.
const HIDDEN_TEXT = ".screen-reader-text, .sr-only, .visually-hidden";

// Typeset the formulas inside already-parsed markup. Only text nodes are
// touched, so the feed's own structure is left exactly as the sanitizer left it.
function typesetInto(doc, root, batch) {
	const texts = [];
	const walk = (n) => {
		for (const c of n.childNodes) {
			if (c.nodeType === 3) texts.push(c);
			// Preformatted text is quoted verbatim; it is not maths — unless it
			// says it is, which is how both Zotero's note editor and MathJax
			// write a displayed formula.
			else if (c.nodeType === 1
				&& (!/^(pre|code)$/.test(c.localName) || /math/.test(c.className || ""))) walk(c);
		}
	};
	walk(root);
	for (const t of texts) {
		const frag = doc.createDocumentFragment();
		inlineInto(doc, frag, t.nodeValue, batch);
		t.replaceWith(frag);
	}
}

// Some feeds mark maths with a class instead of delimiters (the Stack Exchange
// network does, and MathJax's convention is the same). Give those the
// delimiters splitMath needs, before the text nodes are typeset.
function markClassMath(root) {
	for (const el of root.querySelectorAll('[class*="math"]')) {
		const body = el.textContent || "";
		if (!body.trim() || body.includes("$")) continue;
		// An environment or a \tag is display maths and KaTeX refuses it inline —
		// "{equation} can be used only in display mode" — so the delimiters we
		// invent have to say which kind it is.
		const display = /\\begin\s*\{|\\tag\b/.test(body);
		const d = display ? "$$" : "$";
		el.textContent = d + body + d;
	}
}

// The whole description, as an element.
function abstractNode(doc, raw, baseURL, isAlive, onSlice) {
	const box = el(doc, "div", "abs");
	raw = inlineImgMath(doc, raw);
	const view = doc.defaultView;
	const batch = view && view.requestAnimationFrame ? { count: 0, deferred: [] } : null;

	const frag = looksMarkup(raw) ? sanitizedFragment(doc, raw, baseURL) : null;
	if (frag && frag.querySelector && frag.querySelector(REAL_HTML)) {
		for (const hidden of frag.querySelectorAll(HIDDEN_TEXT)) hidden.remove();
		markClassMath(frag);
		typesetInto(doc, frag, batch);
		box.append(frag);
		if (batch && batch.deferred.length) flushMath(view, box, batch.deferred, isAlive, onSlice);
		return box;
	}

	// Otherwise it was prose all along, and any markup in it is the importer's.
	for (const t of paragraphs(sourceText(doc, raw))) {
		const p = el(doc, "p");
		inlineInto(doc, p, t, batch);
		box.append(p);
	}
	if (batch && batch.deferred.length) flushMath(view, box, batch.deferred, isAlive, onSlice);
	return box;
}


// A riffle window outlives the plugin that opened it. Its listeners are bound
// to a sandbox that no longer exists, so every keypress in it throws — and
// openDialog reuses a window by name rather than replacing it, so the next
// install inherits the wreck instead of a clean window. Close them on the way in.
function closeOrphanWindows() {
	safe(() => {
		const e = Services.wm.getEnumerator(null);
		while (e.hasMoreElements()) {
			const w = e.getNext();
			if (w === win) continue;
			safe(() => {
				const root = w.document && w.document.documentElement;
				if (root && root.hasAttribute(RIFFLE_ATTR)) w.close();
			});
		}
	});
}

// The collection a deck was last dealt from, so the Tools menu — which has no
// row you right-clicked to go on — opens where you left off.
function lastDeckID() {
	const id = parseInt(safe(() => Zotero.Prefs.get(DECK_PREF), ""), 10);
	return Number.isInteger(id) && safe(() => !!Zotero.Collections.get(id), false) ? id : null;
}

// From the Tools menu: the collection you riffled last, or the first one there
// is. Which one hardly matters — f switches without leaving the window.
function openSomeCollection() {
	const id = lastDeckID() || safe(() => (flatCollections()[0] || {}).id, null);
	if (!id) {
		return safe(() => Services.prompt.alert(Zotero.getMainWindow(),
			"Feed Riffle", "There are no collections to riffle."));
	}
	return openCollection(id);
}

function openCollection(collectionID) {
	if (!collectionID) return;
	safe(() => Zotero.Prefs.set(DECK_PREF, String(collectionID)));
	endSitting("collection");
	// Zotero's own View setting until you say otherwise in the help sheet, so a
	// deck holds what the items list holds for anyone who never opens it. Only
	// on the way in: switching between collections keeps this window's own s.
	if (!win || win.closed || isFeedMode()) {
		deep = prefOn(DEEP_PREF, safe(() => !!Zotero.Prefs.get("recursiveCollections"), false));
	}
	mode = "collection";
	scopeColl = collectionID;
	scopeLib = null;
	scopeGroup = null;
	return openWindow();
}

function open(libraryID) {
	endSitting("feed");
	mode = "feed";
	scopeColl = null;
	scopeGroup = null;
	scopeLib = libraryID || null;
	return openWindow();
}

// A group of feeds, dealt as one deck. Still a feed deck in every other way:
// the same keys, the same filing, the same clock.
function openGroup(name) {
	if (!groupRows().some((r) => r.id === name)) return;
	endSitting("feed");
	mode = "feed";
	scopeColl = null;
	scopeLib = null;
	scopeGroup = name;
	return openWindow();
}

// Release every deck cache and in-flight preview when the riffle window closes
// or the plugin shuts down, so closed sittings do not retain Zotero items,
// parsed feed documents, or PDF tasks in memory.
function clearSession() {
	if (abortPreview) { safe(abortPreview); abortPreview = null; }
	win = null;
	ids = [];
	cursor = 0;
	total = 0;
	cache.clear();
	attachments.clear();
	feedDocs.clear();
	libKeys = new Map();
	undoStack = [];
	deckTitles = null;
	colls = [];
	collRows = [];
	allTags = [];
	tagPool = [];
}

function openWindow() {
	const main = Zotero.getMainWindow();
	if (!main) return;
	if (win && !win.closed) {
		// Already riffling: the tally carries on across feeds.
		win.focus();
		return reload();
	}
	statReset();
	// about:blank rather than a packaged XHTML: opened from a chrome window it
	// inherits chrome privileges, and the whole document is built here anyway.
	// Before opening: anything still around under our name belongs to a previous
	// install and would be reused rather than replaced.
	closeOrphanWindows();
	win = main.openDialog("about:blank", "feed-riffle", features(main));
	if (!win) return;
	const w = win;
	// This fires for the *initial* transient about:blank document too, when the
	// real one loads — nulling `win` unconditionally from it killed the load.
	// Only tear down the session once the built document unloads, or on the next
	// main-thread tick if the window closed before build() finished.
	// Parked on the window so a later install can unhook this one.
	safe(() => { if (w._riffleUnload) w.removeEventListener("unload", w._riffleUnload); });
	w._riffleUnload = (e) => safe(() => {
		saveState(w);
		bankTime();
		if (e && e.target && e.target === w._riffleDoc) {
			if (win === w) clearSession();
			return;
		}
		// Closed while still loading (before build() tagged _riffleDoc): wait a
		// tick so the transient about:blank swap (where w.closed stays false) is
		// told apart from an actual window close.
		if (typeof Services !== "undefined" && Services.tm) {
			Services.tm.dispatchToMainThread(() => safe(() => {
				if (win === w && w.closed) clearSession();
			}));
		}
	});
	w.addEventListener("unload", w._riffleUnload);
	const go = () => reload().catch(oops);
	if (w.document.readyState === "complete") go();
	else w.addEventListener("load", go, { once: true });
}

// The document an about:blank window starts with can be swapped out from under
// us as the real one loads, taking anything already written with it. So never
// hold a `doc` across an await: re-read it, and put the stylesheet back if this
// is a document that has not seen it.
function ensureCSS(w) {
	const doc = w.document;
	doc.title = "Feed Riffle";
	// Marks the window as ours so a later install of this plugin can recognise
	// one left behind by an earlier one.
	safe(() => doc.documentElement.setAttribute(RIFFLE_ATTR, "1"));
	applyFontSize(w);
	ensureKatexCSS(w);
	if (!doc.getElementById("riffle-css")) {
		const style = el(doc, "style", null, CSS);
		style.id = "riffle-css";
		(doc.head || doc.documentElement).append(style);
	}
	return doc;
}

// Whole-window message — loading, errors, and the empty deck all land here.
function paint(w, text) {
	if (!w || w.closed) return;
	const doc = ensureCSS(w);
	if (doc.body) doc.body.replaceChildren(el(doc, "div", "done", text));
}

async function reload() {
	const w = win;
	if (!w || w.closed) return;
	if (abortPreview) { safe(abortPreview); abortPreview = null; }
	paint(w, "Loading…");
	try {
		await loadKatex();
		ids = isFeedMode()
			? await loadIDs(scopeGroup ? groupLibs(scopeGroup) : scopeLib)
			: await loadCollectionIDs(scopeColl);
		total = ids.length;
		// Dealt from a row in Zotero's items list: start on that card. Asked for
		// once and then forgotten, so the next deal starts at the top again, and
		// an item the deck does not hold — filed elsewhere, or already read —
		// leaves you at the top rather than nowhere.
		const want = startAt ? ids.indexOf(startAt) : -1;
		startAt = null;
		cursor = want > 0 ? want : 0;
		cache.clear();
		attachments.clear();
		// A new deal is a good moment to forget a feed we downloaded: Zotero has
		// probably refreshed it since, and nothing in this deck has asked yet.
		feedDocs.clear();
		undoStack = [];
		deckTitles = null;
		colls = flatCollections();
		// Only the deck that offers them pays for the counts.
		if (isFeedMode()) collRows = [];
		else {
			const counts = await collectionCounts();
			collRows = colls.map((c) => ({ id: c.id, name: c.path, n: counts.get(c.id) || 0 }));
		}
		allTags = await loadTags();
		tagPool = allTags.map((name) => ({ name, _norm: norm(name) }));
		// libKeys is only ever queried for feed cards ("in library" badge & dedup).
		libKeys = isFeedMode() ? await loadLibraryKeys() : new Map();
		await hydrate(cursor);
	}
	catch (e) {
		oops(e);
		// A blank window tells you nothing; the message names the failure.
		return paint(w, "Error: " + ((e && e.message) || String(e)));
	}
	if (w.closed) return; // closed while loading
	build(w);
	// A marked feed is reread as the deck is dealt. Behind the card, not in
	// front of it: only the one on screen needs drawing again, and the redraw
	// stands down if a panel is open over it.
	autoReread(w.document, ids.slice()).then((n) => {
		if (n && !w.closed && win === w) safe(() => w._riffleRedraw && w._riffleRedraw());
	}).catch(oops);
}

// One keydown listener on the document, dispatching on which layer is up.
// The panel's own inputs stop propagation for plain typing, so the card
// shortcuts below can stay single-letter.
function build(w) {
	if (abortPreview) { safe(abortPreview); abortPreview = null; }
	const doc = ensureCSS(w);
	if (!doc.body) return;
	w._riffleDoc = doc;
	doc.body.replaceChildren();

	const head = el(doc, "div", "head");
	// The feed name doubles as the scope control: it already says which feed you
	// are in, so it is the obvious place to change it.
	const feedName = el(doc, "span", "feed");
	const count = el(doc, "span", "count");
	head.append(feedName, count);
	let menu = null; // the feed picker, when open

	const closeFeeds = () => {
		if (!menu) return;
		if (menu._onClose) safe(menu._onClose);
		safe(() => doc.removeEventListener("mousedown", menu._onDown, true));
		menu.remove();
		menu = null;
		w.focus();
	};

	// One dropdown, four uses: the feed and collection switcher, the copy list
	// and the jump-to-a-card box. They are all the same gesture — a filtered
	// list under the header that Enter picks from — so they are one widget, and
	// each caller says only what is in the list and what picking does.
	// `rows` are { name, n } and `n` is the trailing figure, or null for none.
	// `sift`, where a caller has one, gets first sight of the query: it can drop
	// rows and hand back what is left of the text to rank them by.
	const pickMenu = ({ placeholder, rows, sel, empty, onPick, sift, make }) => {
		// Pre-normalize once per open so typing does not re-normalize thousands
		// of titles on every keystroke.
		const indexed = rows.map((r) => ({ ...r, _norm: norm(r.name) }));
		const find = (q) => {
			const cut = sift ? sift(q, indexed) : { q, rows: indexed };
			const shown = rank(cut.q, cut.rows, (r) => r.name, (r) => r._norm);
			// A list you can add to: what you typed, offered as its own row when
			// it is not already one.
			const extra = make && cut.q.trim() ? make(cut.q.trim()) : null;
			return extra ? shown.concat([extra]) : shown;
		};
		menu = el(doc, "div", "feedpick");
		const input = doc.createElement("input");
		input.type = "text";
		input.placeholder = placeholder;
		const drop = el(doc, "div", "drop");
		menu.append(input, drop);
		head.append(menu);

		// rank("") is the cap as much as the order: a deck of two thousand cards
		// would otherwise draw two thousand rows on open.
		// ponytail: past the cap the opening selection lands on the last row
		// drawn rather than the one you are on — you type to find it anyway.
		let shown = find("");
		let at = Math.min(Math.max(0, sel || 0), Math.max(0, shown.length - 1));
		let inputTimer = null;

		const paint = () => {
			drop.replaceChildren();
			if (!shown.length) {
				drop.append(el(doc, "div", "none", empty));
				return;
			}
			shown.forEach((r, i) => {
				const row = el(doc, "div", i === at ? "on" : null);
				row.append(el(doc, "span", null, r.name),
					el(doc, "b", null, r.n == null ? "" : String(r.n)));
				row.addEventListener("mousedown", (e) => {
					e.preventDefault();
					at = i;
					choose();
				});
				drop.append(row);
			});
			const on = drop.querySelector(".on");
			if (on) on.scrollIntoView({ block: "nearest" });
		};

		const applyFilter = () => {
			if (inputTimer) { safe(() => w.clearTimeout(inputTimer)); inputTimer = null; }
			shown = find(input.value);
			at = 0;
			paint();
		};
		menu._onClose = () => {
			if (inputTimer) { safe(() => w.clearTimeout(inputTimer)); inputTimer = null; }
		};

		// The menu goes before the action runs: everything it can do acts on the
		// window behind it, and one of them rebuilds that window from the body
		// down, which would strand this one's listener on the document.
		const choose = () => {
			if (inputTimer) applyFilter();
			const r = shown[at];
			if (!r) return;
			closeFeeds();
			onPick(r);
		};

		menu.addEventListener("keydown", (e) => {
			if (e.key === "Escape") { e.preventDefault(); e.stopPropagation(); return closeFeeds(); }
			if (e.key === "Enter") { e.preventDefault(); e.stopPropagation(); return choose(); }
			if (e.key === "ArrowDown" || e.key === "ArrowUp") {
				e.preventDefault(); e.stopPropagation();
				if (inputTimer) applyFilter();
				if (!shown.length) return;
				at = (at + (e.key === "ArrowDown" ? 1 : -1) + shown.length) % shown.length;
				return paint();
			}
			e.stopPropagation(); // ordinary typing stays in the box
		});
		input.addEventListener("input", () => {
			if (inputTimer) { safe(() => w.clearTimeout(inputTimer)); inputTimer = null; }
			if (indexed.length > DEBOUNCE_ROWS) inputTimer = w.setTimeout(applyFilter, DEBOUNCE_MS);
			else applyFilter();
		});
		// Clicking anywhere else dismisses it, the way a menu should.
		menu._onDown = (e) => {
			if (!menu.contains(e.target) && e.target !== feedName) closeFeeds();
		};
		doc.addEventListener("mousedown", menu._onDown, true);

		paint();
		input.focus();
	};

	// One list of everything this window could be riffling — every feed and
	// every collection — so f changes deck and mode in the same gesture, and
	// going from a feed deck to a collection no longer means the Tools menu.
	// The half you are in comes first, and the other half carries counts only
	// where they have already been paid for.
	const openFeeds = () => {
		if (menu) return closeFeeds();
		const feed = isFeedMode();
		// Counts on the collections only where the deck has already paid for
		// them; from a feed they would be a query each, for a list you are
		// passing through.
		const rows = deckRows(feed, feedRows(), collRows.length
			? collRows
			: colls.map((c) => ({ id: c.id, name: c.path, n: null })), groupRows());
		if (rows.length < 2) return flash("Nothing else to riffle");
		const here = feed ? scopeLib : scopeColl;
		const isHere = (r) => isDeckHere(r, feed, here, scopeGroup);
		pickMenu({
			placeholder: "Search feeds, groups and collections (@f, @c, @g)…",
			rows,
			sift: (q, all) => {
				const cut = deckSift(q);
				return {
					q: cut.q,
					rows: cut.kind ? all.filter((r) => deckKind(r) === cut.kind) : all,
				};
			},
			// Opens on whichever one you are already riffling.
			sel: rows.findIndex(isHere),
			empty: "No matching feed, group or collection",
			onPick: (r) => {
				if (isHere(r)) return;
				// The same doors the menus use, so switching here sets a deck up
				// exactly as opening it from the library would.
				const go = r.group ? openGroup(r.id) : r.coll ? openCollection(r.id) : open(r.id);
				Promise.resolve(go).catch(oops);
			},
		});
	};

	// Zotero has no folders for feeds, so this is where ours are made: the same
	// dropdown, over the same header, listing the groups this feed is in and the
	// ones it is not. Typing a name that is not there yet offers to make it.
	const doGroup = () => {
		if (menu) return closeFeeds();
		if (!isFeedMode()) return;
		const item = current();
		const lib = (item && item.libraryID) || scopeLib;
		const url = lib && feedAddress(lib);
		if (!url) return flash("No feed to put in a group");
		const feedName2 = safe(() => Zotero.Libraries.get(lib).name, "this feed");
		const mine = readGroups();
		const inIt = (g) => g.urls.includes(url);
		const rows = mine.map((g) => ({
			id: g.name,
			// The tick goes on the end: a mark in front of the name is a
			// character the search has to get past first.
			name: g.name + (inIt(g) ? " \u2713" : ""),
			n: g.urls.length,
		}));
		pickMenu({
			placeholder: "Group \u201c" + feedName2 + "\u201d\u2026",
			rows,
			empty: "No group of that name yet \u2014 type one",
			make: (q) => (mine.some((g) => g.name.toLowerCase() === q.toLowerCase())
				? null
				: { id: q, name: "New group \u201c" + q + "\u201d", n: null }),
			onPick: (r) => {
				const added = setGrouped(r.id, url);
				flash(added
					? feedName2 + " \u2192 " + groupName(r.id)
					: feedName2 + " out of " + groupName(r.id));
			},
		});
	};

	// Something off this card, in the clipboard. Which thing is a menu rather
	// than a guess: a link, a reference line and the DOI are wanted about
	// equally often, and picking from five rows is faster than a key each.
	const openCopy = () => {
		if (menu) return closeFeeds();
		const item = current();
		if (!item) return;
		const rows = copyChoices({
			title: deLatex(safe(() => item.getField("title"), "") || ""),
			authors: authorLine(safe(() => item.getCreators(), []) || [], 8, ", "),
			year: shortDate(safe(() => item.getField("date"), "") || "").slice(0, 4),
			doi: safe(() => item.getField("DOI"), "") || "",
			url: safe(() => item.getField("url"), "") || "",
			abstract: splitAbstract(safe(() => item.getField("abstractNote"), "")).body,
			key: citeKey(item),
		}).map((c) => ({ ...c, n: oneLine(c.text) }));
		if (!rows.length) return flash("Nothing on this card to copy");
		pickMenu({
			placeholder: "Copy…",
			rows,
			empty: "No matching field",
			onPick: (r) => {
				const ok = safe(() => {
					Zotero.Utilities.Internal.copyTextToClipboard(r.text);
					return true;
				}, false);
				flash(ok ? "Copied the " + r.name.toLowerCase()
					: "Could not reach the clipboard");
			},
		});
	};

	// Somewhere in the deck by name, rather than by pressing → until it turns
	// up. The titles are one query on the first press and then kept, so a deck
	// you never jump in never pays for them.
	const openJump = () => {
		if (menu) return closeFeeds();
		if (!ids.length) return flash("Nothing to jump to");
		// The array itself, not a copy: reload() replaces it, so identity is an
		// exact "is this still the same deck" — while a trash or a move, which
		// splice it in place, leave both the titles and the places right.
		const deck = ids;
		const show = (titles) => {
			// Opened something else, or redealt, while the titles were read.
			if (menu || ids !== deck) return;
			pickMenu({
				placeholder: "Jump to…",
				rows: deck.map((id, i) => ({
					at: i,
					name: titles.get(id) || "(untitled)",
					n: i + 1,
				})),
				sel: cursor,
				empty: "No matching card",
				onPick: (r) => jump(r.at),
			});
		};
		if (deckTitles) return show(deckTitles);
		loadDeckTitles(deck).then((titles) => {
			if (ids !== deck) return;  // a redeal already cleared the cache
			deckTitles = titles;
			show(titles);
		}).catch((e) => { oops(e); flash("Could not read the deck's titles"); });
	};

	// Help and settings, in the same slot as the feed picker and held in the
	// same `menu`: one thing is open over the header at a time, the card keys
	// go quiet while it is, and clicking away closes it — all of which the
	// picker already arranged for. What is in it is the keys the bar no longer
	// carries, and the settings worth remembering between sittings — only the
	// ones the deck you are in can use, since the rest would be furniture.
	const openHelp = () => {
		if (menu) return closeFeeds();
		menu = el(doc, "div", "sheet");
		menu.tabIndex = -1;

		const keys = el(doc, "div", "keys");
		// A key listed here is still a key you can press: clicking it puts the
		// sheet away first, since most of them act on the card behind it.
		const andClose = (act) => Array.isArray(act)
			? act.map((f) => f && (() => { closeFeeds(); f(); }))
			: act && (() => { closeFeeds(); act(); });
		hintInto(keys, keyList()
			.filter((k) => k[3] !== "bar")
			.map(([k, what, act]) => [k, what, andClose(act)]));

		// Live, not just remembered: a default you can only see take effect
		// next time is a default you cannot tell you have set.
		const rows = el(doc, "div", "sets");
		const toggle = (label, get, set) => {
			const b = el(doc, "button", "quiet", get() ? "On" : "Off");
			b.addEventListener("mousedown", (e) => {
				e.preventDefault();
				set(!get());
				b.textContent = get() ? "On" : "Off";
			});
			const row = el(doc, "div", "srow");
			row.append(el(doc, "span", null, label), b);
			rows.append(row);
		};
		if (isFeedMode()) {
			// Per feed, not per window: the card on screen says which feed, and
			// on an all-feeds deck that is the one you are looking at.
			const lib = safe(() => current().libraryID, null) || scopeLib;
			if (lib) {
				toggle("Always reread this feed from the feed itself",
					() => rereads(lib),
					(on) => {
						setReread(lib, on);
						if (!on) return;
						closeFeeds();
						doRefetch();
					});
			}
			// Only where there is somewhere to log to. Answering here is the
			// same answer the end screen asks for, so it stops asking.
			if (readingTime()) {
				toggle("Log sittings to Reading Time", () => rtAnswer() === true,
					(on) => safe(() => Zotero.Prefs.set(RT_PREF, on)));
			}
		}
		else {
			toggle("Open cards on the page, not the description",
				() => previewAll,
				(on) => {
					safe(() => Zotero.Prefs.set(PAGES_PREF, on));
					if (on !== previewAll) doPreviewAll();
				});
			// This one redeals the deck, and redealing rebuilds the window
			// from the body down — so the sheet goes away first, the way the
			// feed picker does before it switches decks. The flash says it
			// took. The other toggle only redraws a card, so it can stay.
			toggle("Include subcollections",
				() => deep,
				(on) => {
					safe(() => Zotero.Prefs.set(DEEP_PREF, on));
					if (on === deep) return;
					closeFeeds();
					doDeep();
				});
		}
		// Not about this window at all, but this is the only settings sheet there
		// is, and a key you cannot find the switch for is a key you cannot undo.
		toggle("Space in Zotero's item list deals from that item",
			() => prefOn(SPACE_PREF, true),
			(on) => safe(() => Zotero.Prefs.set(SPACE_PREF, on)));
		toggle("Show the finish summary", summaryOn,
			(on) => safe(() => Zotero.Prefs.set(STATS_PREF, on)));

		menu.append(el(doc, "h2", null, "Keys"), keys,
			el(doc, "h2", null, "Settings"), rows);
		head.append(menu);

		menu.addEventListener("keydown", (e) => {
			e.stopPropagation();
			if (e.key === "Escape" || e.key === "?" || e.key === "/") {
				e.preventDefault();
				closeFeeds();
			}
		});
		// Clicking away closes it — but not into the hint bar, which is where
		// the ? that opens it lives. Dismissing there would swallow the click
		// and reopen on the next line down, so the button would never close
		// the sheet. The other hints keep working with it up, which is what a
		// button on screen ought to do.
		menu._onDown = (e) => {
			if (!menu.contains(e.target) && !bar.contains(e.target)) closeFeeds();
		};
		doc.addEventListener("mousedown", menu._onDown, true);
		menu.focus();
	};

	feedName.addEventListener("click", openFeeds);

	const cardBox = el(doc, "div", "card");
	// Links open in the real browser: this window is the riffle UI, and
	// navigating it away would end the session. Delegated from the card, which
	// outlives each render, so it covers the description and the item URL both.
	const openLinks = (e) => {
		const a = e.target && e.target.closest && e.target.closest("a[href]");
		if (!a) return;
		e.preventDefault();
		safe(() => Zotero.launchURL(a.href));
	};
	cardBox.addEventListener("click", openLinks);
	const bar = el(doc, "div", "bar");
	doc.body.append(head, cardBox, bar);

	let panel = null;      // the filing panel, or null when just riffling
	let dir = "from-right"; // which way the last card came in
	let ghost = null;       // the outgoing card, mid-flight
	let nextFeeds = [];     // feeds still waiting, offered on the done screen
	let nextSel = 0;
	let nextDrop = null;    // that list, so moving the selection need not redraw
	let noteInput = null;   // the end screen's note field, while one is up

	// Moving the selection repaints the rows in place. Going through render()
	// would re-enter draw(), which rebuilds the list and resets nextSel — so the
	// selection could never actually move.
	const paintNext = () => {
		if (!nextDrop) return;
		[...nextDrop.children].forEach((row, i) => row.classList.toggle("on", i === nextSel));
	};

	// The card you just acted on flies off the way you sent it: left for
	// discard, right for keep. Cloned and thrown away rather than retained, and
	// never more than one in the air however fast you riffle.
	const flick = (way) => {
		const reduce = safe(() => w.matchMedia("(prefers-reduced-motion: reduce)").matches, false);
		if (reduce) return;
		const drop = () => { if (ghost) { ghost.remove(); ghost = null; } };
		drop();
		const r = cardBox.getBoundingClientRect();
		if (!r.height) return;
		ghost = cardBox.cloneNode(true);
		ghost.className = "card ghost out-" + way; // keeps the card's own styling
		ghost.style.cssText = `position:fixed;left:${r.left}px;top:${r.top}px;`
			+ `width:${r.width}px;height:${r.height}px;`;
		doc.body.append(ghost);
		ghost.scrollTop = cardBox.scrollTop; // leave from where you were reading
		ghost.addEventListener("animationend", drop, { once: true });
		w.setTimeout(drop, 500); // in case the event never lands
	};

	// Fade the bottom edge while there is more description below.
	const paintFade = () => {
		const more = cardBox.scrollTop + cardBox.clientHeight < cardBox.scrollHeight - 4;
		cardBox.classList.toggle("more", more);
	};
	cardBox.addEventListener("scroll", paintFade);
	// Held-down arrow keys repeat far faster than a saveTx round-trip. Without
	// this, two presses read the same card, marked it read once, and advanced
	// the cursor twice — the item in between was never shown.
	let busy = false;
	let skipped = 0; // this session, for the count on the done screen
	let ending = false; // showing the summary on the way out
	let previewAtt = 0; // the attachment it is for, so a late one can be dropped
	let previewing = false; // p, and only for the card you pressed it on
	let previewAll = prefOn(PAGES_PREF, false); // P: pages rather than descriptions
	let noteAll = false;    // N: the notes stay open and follow the deck
	let shutPanel = null;   // closes whatever panel is open, from outside it
	let followID = null;    // the card the open panel is following, under N
	const guard = (p) => {
		busy = true;
		// A write redraws the card while it is still in flight, so the notes
		// cannot come back until it has landed. Here is where it has landed.
		return p.finally(() => { busy = false; noteFollow(); });
	};

	// A row in the copy menu says what it would put in the clipboard, on one
	// line — an abstract is a paragraph, and the menu is a menu.
	const oneLine = (text) => {
		const one = String(text).replace(/\s+/g, " ").trim();
		return one.length > 52 ? one.slice(0, 51) + "…" : one;
	};

	const flash = (text) => {
		const f = el(doc, "div", "flash", text);
		doc.body.append(f);
		w.setTimeout(() => f.remove(), 1600);
	};

	const current = () => cache.get(ids[cursor]);

	// Third element of a hint: what its key does. With one, the whole hint —
	// key and words — becomes a button; with an array, each key in a "+/−"
	// pair gets its own. mousedown, not click, so a panel input keeps focus and
	// the keyboard still works the moment after you use the mouse.
	const arm = (node, fn) => {
		node.classList.add("hit");
		node.addEventListener("mousedown", (e) => { e.preventDefault(); fn(); });
	};
	const hintInto = (node, triples) => {
		node.replaceChildren();
		for (const [k, what, act] of triples) {
			const span = el(doc, "span");
			const many = Array.isArray(act);
			k.split("/").forEach((key, i) => {
				if (i) span.append(" / ");
				const kb = el(doc, "kbd", null, key);
				if (many && act[i]) arm(kb, act[i]);
				span.append(kb);
			});
			span.append(" " + what);
			if (act && !many) arm(span, act);
			node.append(span);
		}
	};
	const hint = (triples) => hintInto(bar, triples);

	// The numbers file into recent collections without the panel; clicking that
	// hint opens the panel, which is where those same collections are listed.
	// Every key the card answers to, in one list read two ways: the bar carries
	// the ones you reach for all day, and ? has the rest. A fourth element says
	// which — `true` for keys that live only in the sheet, "bar" for the one
	// that opens it. The bar is still what the window is sized to hold.
	const sized = () => [() => setScale(fontScale + SIZE_STEP),
		() => setScale(fontScale - SIZE_STEP)];
	const keyList = () => (isFeedMode()
		? [["←", "discard", doDiscard], ["→", "keep", () => openPanel()],
			["s", "skip", doSkip], ["u", "undo", doUndo],
			["1–9", "recent", () => openPanel()], ["f", "deck", openFeeds],
			["o", "open", openURL, true],
			["O", "show in library", showInLibrary, true],
			["c", "copy…", openCopy, true],
			["G", "group this feed", doGroup, true],
			["F", "reread this feed", doRefetch, true],
			["R", "refresh the feed", doRefresh, true],
			["+/−", "size", sized(), true],
			["0", "reset size", () => setScale(1), true],
			["↑/↓/Space", "scroll", null, true],
			["[ ] q e", "the same as ←/→", null, true],
			["?", "help", openHelp, "bar"],
			["Esc", "close", stop]]
		: [["←/→", "browse", [prev, next]], ["r", "random", doRandom],
			["⇧←/⇧→", "jump " + CHUNK,
				[() => jump(cursor - CHUNK), () => jump(cursor + CHUNK)], true],
			["Home/End", "ends", [() => jump(0), () => jump(ids.length - 1)], true],
			["t", "tags", () => openPanel(manageJob("tags", current()))],
			["n/N", "notes", [() => openNotes(), doNoteAll]],
			["m", "move", () => openPanel(manageJob("move", current()))],
			["a", "add to", () => openPanel(manageJob("add", current()))],
			["x", "trash", doTrash], ["p/P", "page", [doPreview, doPreviewAll]],
			["u", "undo", doUndo],
			["s", "subcollections", doDeep, true],
			["f", "deck", openFeeds], ["g", "go to…", openJump, true],
			["o", "open", openURL, true],
			["O", "show in library", showInLibrary, true],
			["c", "copy…", openCopy, true],
			["+/−", "size", sized(), true],
			["0", "reset size", () => setScale(1), true],
			["↑/↓/Space", "scroll", null, true],
			["[ ] q e", "the same as ←/→", null, true],
			["?", "help", openHelp, "bar"],
			["Esc", "close", stop]]);
	const cardHints = () => hint(keyList().filter((k) => k[3] !== true));

	// --- the card ---------------------------------------------------------

	function render() {
		noteInput = null;   // whatever is drawn next puts back its own, or none
		try { draw(); }
		catch (e) {
			oops(e);
			cardBox.className = "card";
			cardBox.replaceChildren(el(doc, "div", "done",
				"Error drawing this item: " + ((e && e.message) || String(e))));
			hint([["→", "skip"], ["Esc", "close"]]);
		}
	}

	// What the sitting came to. Quiet by design — it is the last thing between
	// you and the door, not a scoreboard — and it can be turned off from
	// itself, with the way back in the same place and nowhere else.
	function summaryBox(stopped) {
		const line = summaryLine(isFeedMode()
			? [[stat.kept, "kept"], [stat.dropped, "discarded"], [stat.skipped, "skipped"]]
			: [[stat.kept, "changed"], [stat.dropped, "trashed"]], stat.spent);
		if (!line) return null;
		const quiet = (label, on) => {
			const b = el(doc, "button", "quiet", label);
			b.addEventListener("mousedown", (e) => {
				e.preventDefault();
				safe(() => Zotero.Prefs.set(STATS_PREF, on));
				render();
			});
			return b;
		};
		const box = el(doc, "div", "sum");
		if (summaryOn()) {
			box.append(el(doc, "div", "figures", line));
			// Switched off where it interrupts you. On a screen you reached by
			// finishing the deck there is nothing to switch off: it was going to
			// be here anyway.
			if (stopped) box.append(quiet("Don't show this summary again", false));
			return box;
		}
		// Off, so Esc now closes without stopping here — which leaves the finish
		// screen as the one place to change your mind.
		if (stopped) return null;
		box.append(quiet("Show the summary again", true));
		return box;
	}

	// Asked once, the first time a sitting ends with something worth logging and
	// Reading Time is there to log it to. Either answer is remembered, so this
	// is a question you see once and then never again.
	function askBox() {
		if (!isFeedMode() || rtAnswer() !== undefined || !readingTime()) return null;
		statTick();
		if (stat.spent < 60000) return null;
		const box = el(doc, "div", "sum");
		box.append(el(doc, "div", "figures", `Keep ${fmtSpan(stat.spent)} in Reading Time?`));
		const answer = (label, on) => {
			const b = el(doc, "button", "quiet", label);
			b.addEventListener("mousedown", (e) => {
				e.preventDefault();
				safe(() => Zotero.Prefs.set(RT_PREF, on));
				render();
			});
			return b;
		};
		const row = el(doc, "div", "asks");
		row.append(answer("Yes, and from now on", true), answer("No", false));
		box.append(row);
		return box;
	}

	// A line about the sitting, carried into the Reading Time row banked as the
	// window closes. Only where there is going to be a row: the question already
	// answered yes, the other plugin still there, and enough on the clock for it
	// to be kept. Never focused on arrival — the arrows and Enter belong to the
	// feed list until you ask for the field with `n`.
	function noteBox() {
		if (!isFeedMode() || rtAnswer() !== true || !readingTime()) return null;
		statTick();
		if (stat.spent < 60000) return null;
		const box = el(doc, "div", "sum");
		noteInput = doc.createElement("input");
		noteInput.type = "text";
		noteInput.className = "note";
		noteInput.placeholder = "What this sitting was…";
		noteInput.value = stat.note || "";
		// Kept on every keystroke, so closing the window mid-word still keeps it.
		noteInput.addEventListener("input", () => {
			stat.note = noteInput.value.trim() || null;
		});
		box.append(noteInput);
		return box;
	}

	// Where riffling ends. `stopped` only says how you got here: by pressing Esc
	// on a card, rather than by running the deck out.
	function endScreen(stopped) {
		cardBox.className = "card";
		const done = el(doc, "div", "done");
		const left = Math.max(0, ids.length - cursor);
		done.append(
			el(doc, "div", "big", total ? "✓" : "—"),
			el(doc, "div", null, isFeedMode()
				? deckLine(Math.max(0, cursor - skipped), total, skipped, left)
				: seenLine(cursor, total, left)),
		);

		const sum = summaryBox(stopped);
		if (sum) done.append(sum);

		const ask = askBox();
		if (ask) done.append(ask);

		const note = noteBox();
		if (note) done.append(note);

		// Reaching the end of one feed is the moment you are most likely to want
		// another, so the ones still waiting are offered here rather than left
		// for you to go and find.
		nextFeeds = isFeedMode()
			? feedRows().filter((r) => r.id !== null && r.n > 0 && r.id !== scopeLib)
			: [];
		nextSel = 0;
		nextDrop = null;
		if (nextFeeds.length) {
			const box = el(doc, "div", "next");
			box.append(el(doc, "div", "nextlabel", "Still waiting"));
			const drop = el(doc, "div", "drop");
			nextFeeds.forEach((r, i) => {
				const row = el(doc, "div", i === nextSel ? "on" : null);
				row.append(el(doc, "span", null, r.name), el(doc, "b", null, String(r.n)));
				row.addEventListener("mousedown", (e) => {
					e.preventDefault();
					nextSel = i;
					goNext();
				});
				drop.append(row);
			});
			box.append(drop);
			done.append(box);
			nextDrop = drop;
		}

		cardBox.append(done);
		const pickNext = () => {
			nextSel = (nextSel + 1) % nextFeeds.length;
			paintNext();
		};
		const resume = () => { ending = false; render(); };
		hint([]
			.concat(nextFeeds.length
				? [["⏎", "next feed", () => goNext()], ["↑↓", "pick", pickNext]]
				: [["⏎", "close", () => w.close()]])
			.concat(stopped && left ? [["←→", "keep riffling", resume]] : [])
			.concat(noteInput ? [["n", "note", () => noteInput.focus()]] : [])
			.concat([["u", "undo", () => { ending = false; doUndo(); }]])
			.concat(nextFeeds.length || stopped
				? [] : [["r", "reload", () => reload().catch(oops)]])
			// A cleared feed is where you most want more of it.
			.concat(isFeedMode() ? [["R", "refresh", doRefresh]] : [])
			.concat([["Esc", "close", () => w.close()]]));
		feedName.textContent = "";
		count.textContent = "";
	}

	let previewGen = 0;        // monotonic generation for active PDF preview
	let previewTimer = null;   // debounce timer when flipping rapidly in Pages mode
	let previewLateTimer = null; // 20s "taking too long" notice timer
	let previewPdfTask = null; // active pdf.getDocument() loading task
	let previewDoc = null;     // active PDFDocumentProxy while rendering page 1
	let previewRenderTask = null; // active page.render() task
	let previewLastAt = 0;     // last preview request timestamp
	let cardGen = 0;           // monotonic generation for time-sliced card math

	const cancelPreview = () => {
		previewGen++;
		previewAtt = 0;
		if (previewTimer) { safe(() => w.clearTimeout(previewTimer)); previewTimer = null; }
		if (previewLateTimer) { safe(() => w.clearTimeout(previewLateTimer)); previewLateTimer = null; }
		if (previewRenderTask) { safe(() => previewRenderTask.cancel()); previewRenderTask = null; }
		if (previewPdfTask) { safe(() => previewPdfTask.destroy()); previewPdfTask = null; }
		if (previewDoc) { safe(() => previewDoc.destroy()); previewDoc = null; }
	};
	abortPreview = cancelPreview;

	// Zotero's own reader, drawing the file's first page — the one the item pane
	// previews with. A card at a time: the previous pdf.js task is cancelled and
	// destroyed before the next card is drawn, so flipping rapidly in Pages mode
	// never stacks concurrent renders or full-file reads.
	// The whole file, for a small one or where ranges are not on offer.
	async function readWhole(path) {
		if (typeof IOUtils !== "undefined") return IOUtils.read(path);
		const str = await Zotero.File.getBinaryContentsAsync(path);
		return new Uint8Array([...str].map((c) => c.charCodeAt(0)));
	}

	// The first page is a few hundred kilobytes of a file that can be a hundred
	// megabytes, so the file is read in pieces: pdf.js asks for the ranges it
	// needs — the trailer, then the objects page one refers to — and each is a
	// read from disk of that much. The opening bytes go in as the transport's
	// own initial data, and it is told the stream is done, or pdf.js waits for
	// more to arrive by itself and nothing ever draws.
	async function rangeSource(pdf, path, length, stale) {
		const head = await IOUtils.read(path, { offset: 0, maxBytes: Math.min(length, 65536) });
		if (stale()) return null;
		const source = new pdf.PDFDataRangeTransport(length, head, true);
		source.requestDataRange = (begin, end) => {
			if (stale()) { safe(() => source.abort()); return; }
			IOUtils.read(path, { offset: begin, maxBytes: end - begin })
				.then((bytes) => {
					if (stale()) safe(() => source.abort());
					else source.onDataRange(begin, bytes);
				})
				.catch((e) => { oops(e); safe(() => source.abort()); });
		};
		return source;
	}

	// Ranges are an optimisation, so they are never the reason a page fails to
	// appear: if one does not answer quickly the file is read whole instead —
	// up to WHOLE_PDF_CAP, so a huge scanned PDF can never OOM Zotero.
	async function wholeDoc(pdf, path, size, stale) {
		if (!canReadWholePDF(size)) {
			throw new Error("the file is too large (" + Math.round(size / (1024 * 1024)) + " MB) for a full read");
		}
		if (stale()) return null;
		const data = await readWhole(path);
		if (stale()) return null;
		const task = pdf.getDocument({ data, isEvalSupported: false });
		previewPdfTask = task;
		try {
			const file = await task.promise;
			if (stale()) { safe(() => file.destroy()); return null; }
			return file;
		}
		finally { if (previewPdfTask === task) previewPdfTask = null; }
	}

	async function openDoc(pdf, path, size, stale) {
		const whole = async () => {
			const file = await wholeDoc(pdf, path, size, stale);
			return file ? { file, ranged: false } : null;
		};
		if (!(size > 256 * 1024) || typeof IOUtils === "undefined") return whole();
		const range = await rangeSource(pdf, path, size, stale);
		if (!range || stale()) return null;
		const task = pdf.getDocument({ range, isEvalSupported: false });
		previewPdfTask = task;
		let timer = null;
		try {
			const file = await Promise.race([
				task.promise,
				new Promise((_, no) => {
					timer = w.setTimeout(() => no(new Error("ranged read timed out")), 6000);
				}),
			]);
			if (stale()) { safe(() => file.destroy()); return null; }
			return { file, ranged: true };
		}
		catch (e) {
			safe(() => task.destroy());
			if (previewPdfTask === task) previewPdfTask = null;
			if (stale()) return null;
			oops(e);
			return whole();
		}
		finally {
			if (timer) w.clearTimeout(timer);
			if (previewPdfTask === task) previewPdfTask = null;
		}
	}

	// Did anything actually land on it? pdf.js swallows an error inside a
	// content stream by design — stopAtErrors is off — so a glyph it could not
	// build, or a stream it could not read, resolves the render and leaves the
	// paper white. Sampled through a small copy rather than read pixel by
	// pixel: one downscale and one readback, whatever the page's size, and ink
	// anywhere on the page survives being averaged into a 128th of it.
	const hasInk = (canvas) => safe(() => {
		const d = canvas.ownerDocument;
		if (!d) return true;
		const small = d.createElement("canvas");
		small.width = small.height = 128;
		const c = small.getContext("2d", { willReadFrequently: true });
		c.drawImage(canvas, 0, 0, 128, 128);
		const px = c.getImageData(0, 0, 128, 128).data;
		for (let i = 0; i < px.length; i += 4) {
			if (px[i + 3] > 8 && (px[i] < 250 || px[i + 1] < 250 || px[i + 2] < 250)) return true;
		}
		return false;
	// Unreadable for any other reason — a tainted canvas, no 2d context — is
	// not evidence of a blank page, and retrying for ever would be worse.
	}, true);

	async function renderPage(att, canvas, width, gen) {
		const stale = () => gen !== previewGen || !win || win.closed || w.closed || !canvas.isConnected;
		if (stale()) return false;
		const path = await att.getFilePathAsync();
		if (stale()) return false;
		if (!path) throw new Error("the file has not been downloaded");
		const pdf = await loadPDFJS();
		if (stale()) return false;
		const size = typeof IOUtils !== "undefined"
			? await IOUtils.stat(path).then((st) => st.size).catch(() => 0)
			: 0;
		if (stale()) return false;
		const paint = async (file) => {
			if (!file || stale()) { if (file) safe(() => file.destroy()); return false; }
			previewDoc = file;
			try {
				const page = await file.getPage(1);
				if (stale()) return false;
				const unit = page.getViewport({ scale: 1 });
				// Fit the card's column, then draw at the screen's own resolution
				// so the type is as sharp as the rest of the card.
				const scale = (width / unit.width) * (w.devicePixelRatio || 1);
				const view = page.getViewport({ scale: Math.max(0.2, Math.min(6, scale)) });
				canvas.width = Math.round(view.width);
				canvas.height = Math.round(view.height);
				const rt = page.render({ canvasContext: canvas.getContext("2d"), viewport: view });
				previewRenderTask = rt;
				try { await rt.promise; }
				finally { if (previewRenderTask === rt) previewRenderTask = null; }
				return !stale();
			}
			finally {
				if (previewDoc === file) previewDoc = null;
				safe(() => file.destroy());
			}
		};

		const got = await openDoc(pdf, path, size, stale);
		if (!got || stale()) return false;
		if (!(await paint(got.file)) || stale()) return false;
		if (hasInk(canvas)) return true;
		// Nothing drew. Reading in pieces is the only thing the attempt did that
		// reading the file whole does not, so that is the thing to take away
		// before giving up — provided the file fits within WHOLE_PDF_CAP.
		if (got.ranged && canReadWholePDF(size)) {
			const file = await wholeDoc(pdf, path, size, stale);
			if (!file || stale()) return false;
			if (!(await paint(file)) || stale()) return false;
			if (hasInk(canvas)) return true;
		}
		if (stale()) return false;
		throw new Error(got.ranged && !canReadWholePDF(size)
			? "the page drew blank (file too large for a full read)"
			: "the page drew blank");
	}

	function previewNode(att) {
		const box = el(doc, "div", "preview");
		const note = el(doc, "div", "abs empty", "Drawing the first page…");
		const canvas = doc.createElement("canvas");
		box.append(canvas, note);
		const gen = previewGen;
		const mine = att.id;
		const width = Math.max(320, cardBox.clientWidth - 60);
		const start = () => {
			previewTimer = null;
			if (gen !== previewGen || !box.isConnected) return;
			// A page that never arrives should stop saying it is on its way: pdf.js
			// can be waiting on something of its own, and "Drawing…" for ever reads
			// as a plugin that has hung rather than a file that will not open.
			const late = w.setTimeout(() => {
				if (gen === previewGen && previewAtt === mine && !box.classList.contains("ready")) {
					note.textContent = "This page is taking too long — o opens the file.";
				}
			}, 20000);
			previewLateTimer = late;
			// Not inside safe(): a failure here is what the box is for, and it says
			// so on the card rather than only in the error console.
			renderPage(att, canvas, width, gen).then((drawn) => {
				if (drawn && gen === previewGen && previewAtt === mine) box.classList.add("ready");
			}).catch((e) => {
				// A card turned away while pdf.js was mid-flight cancels its task;
				// that is normal, not an error to report or paint onto a dead card.
				if (gen !== previewGen || !box.isConnected) return;
				oops(e);
				const why = (e && e.message) || String(e);
				// A page that drew nothing is not an error you can act on, and the
				// white rectangle it leaves looks exactly like a blank first page.
				// Say which it is.
				note.textContent = why === "the page drew blank"
					? "This page came out blank, twice — o opens the file."
					: "Could not draw the page: " + why;
			}).then(() => {
				w.clearTimeout(late);
				if (previewLateTimer === late) previewLateTimer = null;
			});
		};
		// Start immediately on first open or calm reading; debounce slightly when
		// holding an arrow key through Pages mode so intermediate PDFs never start.
		const now = Date.now();
		const rapid = now - previewLastAt < PREVIEW_RAPID_MS;
		previewLastAt = now;
		if (rapid) previewTimer = w.setTimeout(start, PREVIEW_DEBOUNCE_MS);
		else start();
		return box;
	}

	function draw() {
		cancelPreview();
		const gen = ++cardGen;
		// A panel you opened belongs to the card you opened it on, so a new card
		// takes it away. The one N keeps open belongs to the card itself — and
		// the same card is drawn twice, since the file it has is looked for in
		// the background and redraws the card when it turns up. Taking it away
		// there cost a note half-typed, and put the notes back a beat later.
		if (panel && !(followID && followID === ids[cursor])) {
			panel.remove();
			panel = null;
			shutPanel = null;
			followID = null;
		}
		cardBox.className = "card " + dir;
		cardBox.replaceChildren();
		cardBox.scrollTop = 0;

		// One screen either way: the deck ran out, or you stopped. The figures,
		// the feeds still waiting and the way out are the same — what differs is
		// only that a summary can be switched off where it interrupted you.
		if (ending || cursor >= ids.length) return endScreen(ending);

		nextFeeds = [];
		nextDrop = null;

		const item = current();
		if (!item) { // hydration hasn't caught up; it will, then re-render
			cardBox.append(el(doc, "div", "done", "Loading…"));
			const at = cursor;
			hydrate(at).then(() => {
				if (!win || win.closed || cursor !== at) return;
				// Still missing after a fetch means the id is gone — Zotero's feed
				// cleanup can reap an item while the window sits open. Skip it,
				// rather than asking for it again forever.
				if (!current()) return advance();
				render();
			}).catch(oops);
			return;
		}

		feedName.title = "Switch feed or collection";
		// Only the deck that has one looks a collection up: Collections.get(null)
		// throws, and safe() would log that once per card drawn.
		feedName.textContent = isFeedMode()
			// In a group deck the feed name alone would not say which deck you
			// are in, and the deck name alone would not say where the card came
			// from. Both, then, in that order.
			? (scopeGroup ? scopeGroup + " \u203a " : "")
				+ safe(() => Zotero.Libraries.get(item.libraryID).name, "")
			: safe(() => Zotero.Collections.get(scopeColl).name, "")
				+ (deep ? " + subcollections" : "");
		count.textContent = `${cursor + 1} / ${total}`;

		// hyphens:auto does nothing without a language to hyphenate by. Feeds
		// write this field freely ("en-US", "English", ""), so take a BCP-47
		// looking prefix if there is one and fall back to English.
		const tag = (item.getField("language") || "").trim()
			.match(/^[a-zA-Z]{2,3}(?:-[a-zA-Z0-9]{2,8})?/);
		doc.documentElement.lang = tag ? tag[0] : "en";

		const title = item.getField("title");
		cardBox.append(title
			? mathEl(doc, "h1", null, title)
			: el(doc, "h1", null, "(untitled)"));

		const { kind, body } = splitAbstract(item.getField("abstractNote"));
		const meta = el(doc, "div", "meta");
		const who = authorLine(safe(() => item.getCreators(), []));
		if (who) meta.append(el(doc, "span", "who", who));
		const when = shortDate(item.getField("date"));
		if (when) meta.append(el(doc, "span", "when", when));
		if (kind && isFeedMode()) meta.append(el(doc, "span", "badge " + kind, kind));
		// Matched on DOI or arXiv id, so a v2 announcement finds the v1 you
		// already saved. Worth knowing before you decide what to do with it.
		if (isFeedMode() && libraryCopy(item)) {
			const have = el(doc, "span", "badge have", "in library");
			have.title = "Filing this adds the copy you already have to the collection";
			meta.append(have);
		}
		if (meta.childNodes.length) cardBox.append(meta);

		// The item's own tags: what the feed put there, or what you just did with
		// t. Nothing inferred from the title, the collection or anything else.
		const feedTags = orderTags(item.libraryID,
			safe(() => item.getTags(), []).map((t) => t.tag).filter(Boolean));
		if (feedTags.length) {
			const row = el(doc, "div", "tags");
			for (const t of feedTags) {
				const chip = el(doc, "span", "tag", t);
				const c = tagColor(item.libraryID, t);
				paintTag(chip, c && c.color);
				row.append(chip);
			}
			cardBox.append(row);
		}

		// The page of the file instead of the description: always when there is
		// no description to show, and on p when there is.
		// P says which of the two a card opens on; p is the other one, for the
		// card you are looking at. With no description there is nothing to
		// choose between.
		const att = attachmentFor(item, render);
		const wantPage = previewAll ? !previewing : previewing;
		previewAtt = (att && (wantPage || !body)) ? att.id : 0;
		if (previewAtt) cardBox.append(previewNode(att));
		else if (body) cardBox.append(abstractNode(doc, body, item.getField("url"),
			() => gen === cardGen, paintFade));
		else if (att === undefined) cardBox.append(el(doc, "div", "abs empty", "Looking for a file…"));
		else if (isFeedMode()) {
			cardBox.append(el(doc, "div", "abs empty", "No abstract."),
				offerRefetch("This feed sent nothing but a heading for this item."));
		}
		else cardBox.append(el(doc, "div", "abs empty", "No abstract."));

		// Said plainly, because nothing else on the card would give it away: the
		// text simply stops, reading like a short abstract rather than a lost one.
		if (importerCut(item.getField("abstractNote"))) {
			cardBox.append(offerRefetch(
				"Zotero's feed importer read a \u201c<\u201d in this abstract as the start of "
				+ "an HTML tag and dropped what followed, so it breaks off early. "
				+ "Rereading takes every card in this deck from the same feed; the whole "
				+ "of this one is also at the link below \u2014 o opens it."));
		}

		// The importer parsed the feed as XML, the feed was not valid XML, and its
		// error page was filed as the abstract. What is on the card is whatever
		// of the description that page had quoted before giving up.
		if (isFeedMode() && /^\s*<parsererror[\s>]/i.test(safe(() => item.getField("abstractNote"), "") || "")) {
			cardBox.append(offerRefetch(
				"This feed's XML would not parse, so Zotero stored the parser's error "
				+ "page as the abstract. What is above is whatever of the description "
				+ "the parser had reached before it gave up \u2014 and if it did that "
				+ "here it did it to every card from this feed, which rereading fixes "
				+ "in one go."));
		}

		if (katexError) {
			cardBox.append(el(doc, "div", "warn",
				"Formulas are shown as LaTeX source — KaTeX did not load: " + katexError));
		}

		const url = item.getField("url");
		if (url) {
			const a = el(doc, "a", "url", url);
			a.href = url;
			cardBox.append(a);
		}

		// The bar belongs to whatever is in front: a panel kept across the redraw
		// still owns it, and its own hints are already there.
		if (!panel) cardHints();
		paintFade();
		hydrate(cursor).catch(oops);
		noteFollow();
	}

	// --- moving through the deck ------------------------------------------

	// entry: "" when a card is flying off, since the next one is simply revealed
	// underneath. Skip and undo have no ghost, so they get a slide of their own.
	const advance = (entry) => {
		dir = entry === undefined ? "from-right" : entry;
		previewing = false;
		cursor++;
		render();
	};

	// The deck turns in the same frame the ghost starts moving, not when the
	// write lands. Waiting made the two directions look different: filing does
	// more database work than discarding, so its ghost slid clear of a card
	// that was still the one it had just taken away, and the swap came after.
	// Now the ghost always uncovers the next card, whichever way you sent it.
	const step = (way) => { flick(way); advance(""); };
	// Nothing is lost when a write fails — the feed item stays unread — but the
	// card you were on has already left, so put it back.
	const stepBack = (e, what) => {
		oops(e);
		// The card is coming back, so it is not on the tally either.
		const kind = what === "Discard" ? "dropped" : "kept";
		stat[kind] = Math.max(0, stat[kind] - 1);
		flash(what + " failed — see the error console");
		dir = "from-left";
		cursor = Math.max(0, cursor - 1);
		render();
	};

	// Riffling a collection is reading, not deciding: the arrows only move.
	const prev = () => {
		if (busy || cursor <= 0) return;
		statTick();
		dir = "from-left";
		previewing = false;
		cursor--;
		render();
	};
	const next = () => {
		if (busy || cursor >= ids.length) return;
		statTick();
		advance();
	};

	// A long deck is not read a card at a time end to end: a shifted arrow
	// covers ten and Home and End go to the ends. It stops at the last card
	// rather than the summary — the deck is somewhere you are moving about in,
	// and arriving at the finish screen is something you do by reading to it.
	const jump = (to) => {
		const at = Math.max(0, Math.min(ids.length - 1, to));
		if (busy || !ids.length || at === cursor) return;
		statTick();
		dir = at > cursor ? "from-right" : "from-left";
		previewing = false;
		cursor = at;
		render();
	};

	// Somewhere else in the deck, dealt next. It swaps a card up rather than
	// jumping the cursor: the count stays honest — "seen" is cards you have
	// looked at, not how far down the list you landed — and undo and ← still
	// walk back the order you actually read in.
	// No card twice: the pick is always from beyond the cursor, so a run of r
	// is Fisher-Yates dealt one card at a time rather than a die rolled anew
	// each press. Stepping back with ← is the one way to be dealt one again,
	// which is what stepping back asks for.
	const doRandom = () => {
		if (busy) return;
		const j = randomAhead(cursor, ids.length);
		if (j === null) return;
		const at = cursor + 1;
		[ids[at], ids[j]] = [ids[j], ids[at]];
		next();
	};

	// The file's first page, for the card you are on. It goes back to the
	// description when you move on: a reader for every card would be the thing
	// that made riffling feel slow.
	const doPreview = () => {
		const item = current();
		if (!item || busy) return;
		const att = attachmentFor(item, render);
		if (att === undefined) return flash("Still looking for a file…");
		if (!att) return flash("No PDF on this item");
		previewing = !previewing;
		render();
	};

	// What is filed below this collection, in the deck or not. Zotero's own
	// setting decides to begin with; this is the same switch, for this window.
	const doDeep = () => {
		if (busy) return;
		deep = !deep;
		flash(deep ? "With subcollections" : "This collection only");
		reload().catch(oops);
	};

	// The same, for every card from here on: the notes are open as each card
	// arrives, and the arrows turn cards rather than walking the notes.
	const doNoteAll = () => {
		if (busy) return;
		noteAll = !noteAll;
		flash(noteAll ? "Notes stay open" : "Notes when asked for");
		if (noteAll) noteFollow();
		else if (panel && shutPanel) shutPanel();
	};

	// The same, for every card from here on.
	const doPreviewAll = () => {
		previewAll = !previewAll;
		previewing = false;
		flash(previewAll ? "Pages" : "Descriptions");
		render();
	};

	// Zotero's trash, so nothing is destroyed and undo puts it back in place.
	const doTrash = () => {
		const item = current();
		if (!item || busy) return;
		const at = cursor;
		stat.dropped++;
		statTick();
		flick("left");
		ids.splice(at, 1);
		cache.delete(item.id);
		render();
		guard(trashItem(item).then((back) => {
			pushUndo(undoStack, {
				id: item.id,
				at,
				// Says so rather than being guessed at from the shape: a trash
				// has a revert, and everything with a revert read as a keep.
				kind: "dropped",
				revert: async () => { await back(); ids.splice(at, 0, item.id); },
			});
			flash("Trashed");
		})).catch((e) => {
			oops(e);
			// The card is coming back, so it is not on the tally either.
			stat.dropped = Math.max(0, stat.dropped - 1);
			flash("Trash failed — see the error console");
			ids.splice(at, 0, item.id);
			cursor = at;
			render();
		});
	};

	const doDiscard = () => {
		const item = current();
		if (!item || busy) return;
		stat.dropped++;
		statTick();
		step("left");
		guard(discard(item)).catch((e) => stepBack(e, "Discard"));
	};

	// Most items go to a handful of places, so the handful get a number each.
	// The panel is still there for everything else.
	const fileRecent = (n) => {
		const item = current();
		if (!item || busy || !isFeedMode()) return;
		const id = recentIDs()[n - 1];
		if (!id) return flash("No recent collection " + n);
		const path = (colls.find((c) => c.id === id) || {}).path;
		if (!path) return flash("That collection is gone");
		stat.kept++;
		statTick();
		step("right");
		guard(keep(item, id, [], "").then(() => flash("→ " + path)))
			.catch((e) => stepBack(e, "Save"));
	};

	// The third outcome. Deciding on every single card is what turns a backlog
	// into a wall; this leaves the item unread so it comes back another day.
	const doSkip = () => {
		const item = current();
		if (!item || busy || !isFeedMode()) return;
		// Nothing to undo about a skip, but it still takes a place on the stack:
		// without one, u would un-read an older item while stepping back to this
		// card. toggleRead(false) on an item that was never read is a no-op.
		pushUndo(undoStack, { id: item.id, skip: true });
		skipped++;
		stat.skipped++;
		statTick();
		advance();
	};

	// Esc stops riffling: the summary first, and Esc again to be gone. With the
	// summary turned off, or nothing done to summarise, it just closes.
	const stop = () => {
		if (ending || cursor >= ids.length || !summaryOn()
			|| !(stat.kept + stat.dropped + stat.skipped)) return w.close();
		ending = true;
		render();
	};

	const doUndo = () => {
		if (busy) return;
		guard(undo().then((was) => {
			if (!was) return flash("Nothing to undo");
			// Take it off the tally as well: an undone card was never read.
			const kind = was.kind || (was.skip ? "skipped" : was.revert ? "kept" : "dropped");
			stat[kind] = Math.max(0, stat[kind] - 1);
			if (was.skip) skipped = Math.max(0, skipped - 1);
			// A card taken out of the deck goes back where it was.
			if (was.at !== undefined) {
				dir = "from-left";
				cursor = was.at;
				render();
				return flash("Undone");
			}
			// A change to the card you never left: put it back and stay on it.
			if (was.stay) {
				render();
				return flash("Undone");
			}
			dir = "from-left";
			// The undone item is the one before the cursor, unless we already
			// ran off the end — then it is the last card.
			cursor = Math.max(0, Math.min(cursor, ids.length) - 1);
			render();
			flash("Undone");
		})).catch(oops);
	};

	// Font size. Steps are multiplicative so each press feels the same size at
	// either end of the range, and the result is shown as a percentage because
	// "115%" means something to a reader where "16.8px" does not.
	const setScale = (v) => {
		const next = Math.min(SIZE_MAX, Math.max(SIZE_MIN, Math.round(v * 100) / 100));
		if (next === fontScale) return;
		fontScale = next;
		safe(() => Zotero.Prefs.set(SIZE_PREF, String(fontScale)));
		applyFontSize(w);
		flash(Math.round(fontScale * 100) + "%");
	};

	// Carry on into whichever feed is selected on the done screen.
	const goNext = () => {
		const r = nextFeeds[nextSel];
		if (!r) return;
		nextFeeds = [];
		nextDrop = null;
		// Out of a group and into one feed, if that is where you were.
		scopeGroup = null;
		scopeLib = r.id;
		reload().catch(oops);
	};

	// The item itself when there is one to open — Zotero's own reader, on the
	// attachment it would open from the items list — and the link only when
	// there is no file. A feed card never has one, so it always takes the link.
	const openURL = () => {
		const item = current();
		if (!item) return;
		const url = item.getField("url");
		const link = () => { if (url) safe(() => Zotero.launchURL(url)); };
		if (safe(() => item.isFeedItem, false)) return link();
		guard(item.getBestAttachment().then((att) => {
			if (!att) return link();
			const pane = safe(() => Zotero.getMainWindow().ZoteroPane, null);
			if (pane) return pane.viewAttachment(att.id);
			link();
		})).catch((e) => { oops(e); link(); });
	};

	// The same item, in the main window's items list — Zotero's own view of it,
	// with the panes and the fields the card leaves out. It selects the library
	// or collection holding the item first, so a feed card lands in its feed,
	// and it takes the focus with it: you asked to be over there.
	const showInLibrary = () => {
		const item = current();
		if (!item) return;
		// A feed card that says "in library" is an announcement of something you
		// already have, and the copy is the one worth looking at: it carries the
		// collections, tags and notes the announcement knows nothing about.
		const copy = isFeedMode() ? libraryCopy(item) : null;
		const main = safe(() => Zotero.getMainWindow(), null);
		if (!main || !main.ZoteroPane) return flash("No Zotero window to show it in");
		safe(() => main.focus());
		safe(() => Promise.resolve(main.ZoteroPane.selectItem((copy || item).id))
			.catch(oops));
	};

	// The importer's copy came through mangled, or thin; the feed still has the
	// original. One request fetches the whole feed and the answer is kept for the
	// sitting, so a second card from the same feed costs nothing.
	const doRefetch = () => {
		const item = current();
		if (!item || busy || !isFeedMode()) return;
		flash("Reading the feed\u2026");
		guard(refetchDeck(doc, item.libraryID, ids.slice()).then((got) => {
			if (!got) return flash("Could not read that feed");
			// What the feed no longer carries is worth saying: it is the whole
			// reason a deck this old does not come back fixed all through.
			const bits = [];
			if (got.read) bits.push(got.read + (got.read === 1 ? " card reread" : " cards reread"));
			if (got.gone) bits.push(got.gone + " no longer in the feed");
			flash(bits.join(" \u00b7 ") || "The feed says what Zotero already had");
			if (got.read) render();
		}).catch((e) => {
			oops(e);
			flash("Could not read the feed");
		}));
	};

	// Ask Zotero for the feed again, then deal what came. Your place is kept:
	// the deck comes back around the card you were on, with anything new sitting
	// where its date puts it — usually in front of you, which is the point.
	const doRefresh = () => {
		if (busy || !isFeedMode()) return;
		const item = current();
		// The feed the card came from; with no card in front of you, the deck —
		// which in a group deck is every feed in the group.
		const lib = (item && item.libraryID) || scopeLib
			|| (scopeGroup ? groupLibs(scopeGroup) : null);
		const before = ids.length;
		if (item) startAt = item.id;
		flash("Refreshing\u2026");
		guard(refreshFeeds(lib).then((ok) => {
			if (!ok) {
				startAt = null;
				return flash("No feed to refresh");
			}
			return reload().then(() => {
				const got = ids.length - before;
				flash(got > 0 ? got + (got === 1 ? " new item" : " new items") : "Nothing new");
			});
		}).catch((e) => {
			oops(e);
			startAt = null;
			flash("Could not refresh the feed");
		}));
	};

	// A warning that can do something about itself. The key is in the help sheet,
	// which is exactly where someone meeting a mangled card for the first time is
	// not looking — so the offer is on the card, as the button it describes.
	const offerRefetch = (text) => {
		const box = el(doc, "div", "warn", text);
		const act = (label, fn) => {
			const b = el(doc, "button", "quiet act", label);
			b.addEventListener("mousedown", (e) => { e.preventDefault(); fn(); });
			return b;
		};
		const row = el(doc, "div", "acts");
		row.append(act("Reread this feed \u2014 F", doRefetch));
		// A feed that ships broken XML ships it every week, so the answer to
		// this card is usually the answer to the feed. Off again in the help
		// sheet, where the rest of what this window remembers lives.
		const lib = safe(() => current().libraryID, null);
		if (lib && !rereads(lib)) {
			row.append(act("Always, for this feed", () => {
				setReread(lib, true);
				doRefetch();
			}));
		}
		box.append(row);
		return box;
	};

	// --- the filing panel --------------------------------------------------

	// Filing a feed card: pick a collection, tags and a note, then keep it.
	const fileJob = {
		label: "File to",
		pick: true,
		start: 0,
		run: (item, c, tags, note, dropOld) => {
			stat.kept++;
			statTick();
			step("right");
			guard(keep(item, c.id, tags, note, dropOld)
				.then((r) => flash("→ " + c.path + (!r.trashed ? ""
					: r.moved ? " (old one trashed, " + r.moved + (r.moved === 1 ? " note" : " notes")
						+ " moved)"
					: r.stayed ? " (old one trashed with its notes — another library)"
					: " (old one trashed)"))))
				.catch((e) => stepBack(e, "Save"));
		},
	};

	// The same rows over a collection: what is on the card stays where it is
	// unless you name somewhere else for it to go.
	// One panel, one purpose: tags, a note, or a move. Each shows its own row
	// and nothing else — a note box with a tag box sitting on top of it was
	// only ever the feed's tab-through-everything flow.
	const manageJob = (kind, item, notes) => ({
		label: kind === "add" ? "Add to" : "Move to",
		pick: kind === "move" || kind === "add",
		verb: kind === "add" ? "add here" : "move here",
		only: true,
		// Best effort: the picker marks the shelves it is already on, so you do
		// not file it somewhere it is. Not the guard — that is in run(), after
		// the collections are certainly loaded.
		already: new Set(kind === "add" && item
			? safe(() => item.getCollections(), []) : []),
		start: kind === "tags" ? 1 : kind === "note" ? 2 : 0,
		notes: notes || [],
		// The tags it already has, so the panel is what the item looks like
		// rather than a list of additions.
		// `item` can be absent — the end of the deck, or a card still hydrating.
		// openPanel() turns that away; this must not throw before it gets there.
		tags: kind === "tags" && item
			? orderTags(item.libraryID, safe(() => item.getTags(), []).map((t) => t.tag))
			: [],
		run: (card, c, tags, note) => {
			const at = cursor;
			guard((async () => {
				const undos = [];
				if (kind === "tags") undos.push(await retag(card, tags));
				if (note) undos.push(await addNote(card, note));
				if (c) {
					// Adding is moving from nowhere: moveTo leaves the deck's
					// own collection on when there is no `from`. Adding it to a
					// shelf it is already on would write nothing and leave an
					// undo that takes it off one it was on before you started.
					await Zotero.Items.loadDataTypes([card], ["collections"]);
					if (kind === "add" && card.getCollections().includes(c.id)) {
						return flash("Already in " + c.path);
					}
					undos.push(await moveTo(card, kind === "add" ? null : scopeColl, c.id));
				}
				const back = undos.filter(Boolean);
				if (!back.length) return;
				stat.kept++;
				statTick();
				pushUndo(undoStack, {
					id: card.id,
					at: kind === "move" && c ? at : undefined,
					// Everything but a move leaves the card where it is, so
					// undoing it is a redraw and not a step back through the
					// deck — which is what an undo with no `at` means in feed
					// mode, where the card had already gone.
					stay: !(kind === "move" && c),
					revert: async () => { for (const undo of back.reverse()) await undo(); },
				});
				flash(c ? (kind === "add" ? "+ " : "→ ") + c.path
					: kind === "note" ? "Note added" : "Tags saved");
				// A moved card has left this collection, so the deck closes over
				// it; anything else — an added one included, since it is still
				// filed here too — redraws the card you are still on, which is
				// how a tag you just took off disappears from it.
				if (kind === "move" && c) { ids.splice(at, 1); cache.delete(card.id); }
				render();
			})()).catch((e) => { oops(e); flash("Failed — see the error console"); });
		},
	});

	// Reading the notes is a database trip, so the panel opens after it rather
	// than filling in behind your back. Failing to read them is not a reason to
	// refuse the panel: writing a new one still works.
	function openNotes(browse) {
		const item = current();
		const at = ids[cursor];
		if (!item || panel || busy) return;
		itemNotes(item)
			.catch((e) => { oops(e); return []; })
			.then((notes) => {
				// The deck may have moved on while they were being read.
				if (panel || ids[cursor] !== at) return;
				const job = manageJob("note", item, notes);
				// Opened for you rather than asked for: an item with nothing to
				// read says so, instead of dropping you in the box — where the
				// arrows would be typing rather than turning cards.
				job.browse = !!browse;
				openPanel(job);
				if (panel && browse) followID = at;
			});
	}

	// With N on, the notes follow the deck instead of being asked for card by
	// card. Not on the way out: the finish screen is not a card.
	const noteFollow = () => {
		// Never on top of a picker. The notes take the focus when they open, and
		// a jump box left up behind them answers to nothing: its own keys never
		// fire, and the card handler stands down while a menu is open. That was
		// a window you could only get out of with the mouse.
		if (noteAll && !panel && !menu && !ending && cursor < ids.length) openNotes(true);
	};

	function openPanel(job) {
		const item = current();
		if (!item || panel || busy) return;
		const work = isFeedMode() ? null : (job || manageJob("move", item));
		// Only a job that files somewhere needs somewhere to file to.
		if ((!work || work.pick) && !colls.length) {
			return flash("No collections to file into");
		}
		if (work) return filer(item, null, false, work);
		const copy = libraryCopy(item);
		// Filing a paper you already have leaves you with two records, and only
		// you know whether the old one is worth anything. A hidden toggle would
		// never be found, so it is a question you answer before the picker opens.
		if (copy) return askOld(item, copy);
		filer(item, null, false, fileJob);
	}

	// "You already have this. What happens to the copy you have?"
	function askOld(item, copy) {
		panel = el(doc, "div", "file ask");
		panel.tabIndex = -1; // so the keys land here and not on the card
		doc.body.insertBefore(panel, bar);
		const held = heldPhrase(copy.notes, copy.annots);
		panel.append(el(doc, "div", "dupe",
			"Already in your library. The copy you have holds " + held
			+ ", and filing this announcement makes a second item."));

		const choices = [
			{ label: "Keep both — file the new version alongside", drop: false },
			{ label: "Trash the old one — " + oldFate(copy.notes, copy.annots), drop: true },
		];
		let sel = 0;
		const drop = el(doc, "div", "drop");
		const paint = () => {
			drop.replaceChildren();
			choices.forEach((c, i) => {
				const row = el(doc, "div", i === sel ? "on" : null);
				row.append(el(doc, "span", null, c.label));
				row.addEventListener("mousedown", (e) => {
					e.preventDefault();
					sel = i;
					choose();
				});
				drop.append(row);
			});
		};
		const choose = () => {
			const c = choices[sel];
			panel.remove();
			panel = null;
			filer(item, copy, c.drop, fileJob);
		};
		const back = () => {
			panel.remove();
			panel = null;
			cardHints();
			w.focus();
		};
		const move = (d) => {
			sel = (sel + d + choices.length) % choices.length;
			paint();
		};
		panel.addEventListener("keydown", (e) => {
			e.stopPropagation();
			if (e.key === "Escape") { e.preventDefault(); return back(); }
			if (e.key === "ArrowDown" || e.key === "ArrowUp") {
				e.preventDefault();
				return move(e.key === "ArrowDown" ? 1 : -1);
			}
			if (e.key === "Enter") { e.preventDefault(); return choose(); }
		});
		panel.append(drop);
		paint();
		panel.focus();
		hint([["↑↓", "pick", () => move(1)], ["⏎", "choose", choose], ["Esc", "back", back]]);
	}

	// Built once per right-arrow and thrown away on Escape or save. Three rows,
	// revealed one Tab at a time: collection, then tags, then a note. Enter
	// files the item from wherever you are.
	// job: what the panel is for. `label` names the first row, `pick` says
	// whether a collection is part of the job at all, `start` is the row it
	// opens on, and `run` is what Enter finally does. Feed and collection decks
	// hand it different jobs and share every row.
	function filer(item, copy, dropOld, job) {
		panel = el(doc, "div", "file");
		doc.body.insertBefore(panel, bar);

		const already = job.already || (copy ? copy.colls : new Set());
		// A reminder of what you just chose, where you can still change your
		// mind with Escape.
		const dupeLine = copy ? el(doc, "div", "dupe", dropOld
			? "The old item goes to the trash when this is filed — "
				+ oldFate(copy.notes, copy.annots) + "."
			: "Keeping the old item (" + heldPhrase(copy.notes, copy.annots)
				+ ") — this files a second one.") : null;

		// Last collection first, so Enter alone repeats the previous filing.
		// Recents first, most recent first — so Enter still repeats the last
		// filing, and the rows the number keys reach are the rows on top.
		// Where the copy already sits comes first of all: that is the shelf it
		// belongs on, and seeing it saves you filing it somewhere it is already.
		const recent = recentIDs();
		const place = (c) => {
			if (already.has(c.id)) return -1;
			const i = recent.indexOf(c.id);
			return i < 0 ? recent.length : i;
		};
		const ordered = colls.slice().sort((a, b) => place(a) - place(b));

		const tags = (job.tags || []).slice();
		// Two different things, and conflating them was a trap: reach is how far
		// the rows have been revealed, stage is which one has the focus. Click
		// back into the collection box after tabbing on to tags and the stage
		// follows you there — its dropdown used to stay shut, with no way left
		// to reopen it — while the tag row you already opened stays put.
		let stage = 0; // 0 collection, 1 tags, 2 note
		let reach = 0;

		// -- collection row
		const cRow = el(doc, "div", "row");
		cRow.append(el(doc, "label", null, job.label));
		if (!job.pick) cRow.style.display = "none";
		const cIn = doc.createElement("input");
		cIn.type = "text";
		cIn.placeholder = "Fuzzy search collections…";
		const cDrop = el(doc, "div", "drop");
		cRow.append(cIn, cDrop);
		panel.append(cRow);
		// Under the input, not over it: the dropdown opens upward and would
		// cover anything above the row.
		if (dupeLine) panel.append(dupeLine);

		let shown = [];
		let sel = 0;

		const paintDrop = () => {
			cDrop.replaceChildren();
			if (!shown.length) {
				cDrop.append(el(doc, "div", "none", "No matching collection"));
				return;
			}
			const numbered = !cIn.value.trim();
			shown.forEach((c, i) => {
				const row = el(doc, "div", i === sel ? "on" : null);
				row.append(el(doc, "span", null, c.path));
				if (already.has(c.id)) row.append(el(doc, "b", null, "already in"));
				// By recent position, not row position: the copy's own
				// collections are hoisted above them.
				const n = numbered ? recent.indexOf(c.id) : -1;
				if (n >= 0) row.append(el(doc, "b", null, String(n + 1)));
				row.addEventListener("mousedown", (e) => {
					e.preventDefault();
					sel = i;
					commit();
				});
				cDrop.append(row);
			});
			const on = cDrop.querySelector(".on");
			if (on) on.scrollIntoView({ block: "nearest" });
		};

		let cTimer = null;
		const filter = () => {
			if (cTimer) { safe(() => w.clearTimeout(cTimer)); cTimer = null; }
			shown = rank(cIn.value, ordered, (c) => c.path, (c) => c._norm);
			sel = 0;
			paintDrop();
		};

		const chosen = () => shown[sel] || null;

		// Tabbing on is accepting the row you are on: the box then reads the
		// collection you picked rather than the letters you typed at it.
		const takeCollection = () => {
			const c = chosen();
			if (!c) return;
			cIn.value = c.path;
			shown = [c];
			sel = 0;
			paintDrop();
		};

		// -- tags row (revealed on the first Tab)
		const tRow = el(doc, "div", "row");
		tRow.style.display = "none";
		tRow.append(el(doc, "label", null, "Tags"));
		// The chips and the box you type in are one field, so they wrap
		// together: as its own flex item the box kept whatever sliver was left
		// at the end of the last chip, which on a well-tagged paper was a
		// letter wide.
		const field = el(doc, "div", "field");
		const tIn = doc.createElement("input");
		tIn.type = "text";
		tIn.placeholder = "tag, another tag…";
		const tDrop = el(doc, "div", "drop");
		field.append(tIn);
		tRow.append(field, tDrop);
		panel.append(tRow);

		let tShown = [];
		let tSel = 0;
		// Which chip is under the cursor: -1 is the box you type in, and any
		// other value is a tag picked out for removal. Backspace on an empty box
		// takes aim at the one nearest the caret before it removes it — a key
		// held a moment too long costs you a look rather than a tag — and the
		// arrows walk from there to any other tag on the item.
		let armed = -1;

		const paintChips = () => {
			for (const old of [...field.querySelectorAll(".chip")]) old.remove();
			tags.forEach((name, i) => {
				const chip = el(doc, "span", armed === i ? "chip on" : "chip", name);
				// Not on the armed one: that is wearing the highlight that says
				// Backspace will take it off.
				if (armed !== i) {
					const c = tagColor(item.libraryID, name);
					paintTag(chip, c && c.color);
				}
				// Clicking the tag itself picks it out, the way the arrows do.
				chip.addEventListener("mousedown", (e) => {
					e.preventDefault();
					armed = armed === i ? -1 : i;
					paintChips();
					panelHints();
					tIn.focus();
				});
				const x = el(doc, "button", null, "×");
				x.title = "Remove";
				x.addEventListener("mousedown", (e) => {
					e.preventDefault();
					e.stopPropagation();
					tags.splice(i, 1);
					armed = -1;
					paintChips();
					panelHints();
					tIn.focus();
				});
				chip.append(x);
				// Before the box, so the caret stays at the end of the line the
				// way it does in every other tag field.
				field.insertBefore(chip, tIn);
			});
		};

		let tTimer = null;
		const paintTagDrop = () => {
			if (tTimer) { safe(() => w.clearTimeout(tTimer)); tTimer = null; }
			tDrop.replaceChildren();
			const { partial } = splitTags(tIn.value);
			if (!partial) { tDrop.style.display = "none"; return; }
			const taken = new Set(tags);
			tShown = rank(partial, tagPool.filter((t) => !taken.has(t.name)),
				(t) => t.name, (t) => t._norm).map((t) => t.name);
			if (!tShown.length) { tDrop.style.display = "none"; return; }
			tDrop.style.display = "";
			tShown.forEach((name, i) => {
				const row = el(doc, "div", i === tSel ? "on" : null, name);
				const c = i === tSel ? null : tagColor(item.libraryID, name);
				if (c && c.color) row.style.color = c.color;
				row.addEventListener("mousedown", (e) => {
					e.preventDefault();
					tSel = i;
					takeTag();
				});
				tDrop.append(row);
			});
			const on = tDrop.querySelector(".on");
			if (on) on.scrollIntoView({ block: "nearest" });
		};

		// Move whatever is typed (or highlighted in the dropdown) into a chip.
		const rubOut = () => {
			if (!tags.length) return;
			if (armed < 0) armed = tags.length - 1;
			else {
				tags.splice(armed, 1);
				// Stay where the removed one was, so a second press carries on
				// through the row rather than starting again from the end.
				armed = Math.min(armed, tags.length - 1);
			}
			paintChips();
			panelHints();
		};

		// Left walks back along the tags, right walks towards the box you type
		// in and stops there — where a bare arrow means the caret again.
		const walkTags = (d) => {
			if (!tags.length) return;
			if (armed < 0) { if (d < 0) armed = tags.length - 1; }
			else if (d < 0) armed = Math.max(0, armed - 1);
			else armed = armed + 1 > tags.length - 1 ? -1 : armed + 1;
			paintChips();
			panelHints();
		};

		// Enter takes the highlighted suggestion; Shift+Enter (literal) takes the
		// words as they stand, which is how you make a tag that merely looks
		// like one you already have.
		const takeTag = (literal) => {
			if (tTimer) paintTagDrop();
			const { done, partial } = splitTags(tIn.value);
			for (const t of done) if (!tags.includes(t)) tags.push(t);
			const pick = (!literal && tShown[tSel]) || partial;
			if (pick && !tags.includes(pick)) tags.push(pick);
			tIn.value = "";
			tSel = 0;
			armed = -1;
			paintChips();
			paintTagDrop();
		};

		// -- note row (revealed on the second Tab)
		//
		// What the item already has, read-only, one at a time — there are rarely
		// enough for a list to earn its space, and the arrows walk them. Past the
		// last one is the empty box: writing a note is somewhere you go, not
		// where the panel drops you.
		const notes = job.notes || [];
		// Which note is on screen, unless `writing` — the empty box past the end
		// of them. A panel you asked for with nothing to read starts in the box;
		// one that opened by itself starts on the reading side and says so, so
		// that the arrows keep turning cards.
		let nSel = Math.max(0, notes.length - 1);
		let writing = !notes.length && !job.browse;
		const nRow = el(doc, "div", "row");
		nRow.style.display = "none";
		nRow.append(el(doc, "label", null, "Note"));
		const nWrap = el(doc, "div", "notes");
		const nHead = el(doc, "div", "notehead");
		// Focusable so the panel's own keys keep working while you read: this is
		// where the arrows land when nothing is being typed into.
		const nBody = el(doc, "div", "notebody");
		nBody.tabIndex = -1;
		const nIn = doc.createElement("textarea");
		nIn.rows = 2;
		nIn.placeholder = "Why this one…";
		nWrap.append(nHead, nBody, nIn);
		nRow.append(nWrap);
		panel.append(nRow);
		panel.addEventListener("click", openLinks);

		const onNote = () => (writing ? null : notes[nSel] || null);

		let noteGen = 0;
		const paintNotes = () => {
			const gen = ++noteGen;
			const on = onNote();
			nHead.style.display = notes.length || !writing ? "" : "none";
			nBody.style.display = writing ? "none" : "";
			nIn.style.display = writing ? "" : "none";
			if (!notes.length && !writing) {
				nHead.textContent = "No notes";
				nBody.replaceChildren(el(doc, "div", "empty", "Nothing written about this one yet."));
			}
			else if (on) {
				const when = safe(() => Zotero.Date.sqlToDate(on.dateModified, true)
					.toLocaleDateString(undefined, { day: "numeric", month: "short", year: "numeric" }), "");
				nHead.textContent = `${nSel + 1} of ${notes.length}${when ? " · " + when : ""}`;
				// The same sanitizer the cards use. It drops images, which in a
				// note are usually pasted figures — this is a place to find the
				// note again, not a second note editor.
				const frag = sanitizedFragment(doc, safe(() => on.getNote(), "") || "");
				const batch = w && w.requestAnimationFrame ? { count: 0, deferred: [] } : null;
				// Read here the way it reads in Zotero: its editor stores maths
				// as $…$ inside a span or pre of class "math", and the cards
				// already know how to set that.
				if (frag) safe(() => { markClassMath(frag); typesetInto(doc, frag, batch); });
				nBody.replaceChildren(frag || doc.createTextNode(""));
				if (batch && batch.deferred.length) {
					flushMath(w, nBody, batch.deferred, () => gen === noteGen);
				}
				nBody.scrollTop = 0;
			}
			else if (notes.length) nHead.textContent = "New note";
		};

		const toBox = () => {
			if (writing) return;
			writing = true;
			paintNotes();
			nIn.focus();
			panelHints();
		};

		// Down off the last note is the box; up out of the box is the last note,
		// but only from the very start of it — anywhere else the arrows are
		// editing the text you are typing.
		const walkNotes = (d) => {
			if (writing) {
				if (d > 0) return;
				writing = false;
				nSel = Math.max(0, notes.length - 1);
			}
			else if (d > 0) {
				if (nSel + 1 < notes.length) nSel++;
				else return toBox();
			}
			else if (!nSel) return;
			else nSel--;
			paintNotes();
			(writing ? nIn : nBody).focus();
			panelHints();
		};

		// Escape means "back one row", and only closes from the first one — same
		// as the key does. It puts the row away, rather than only leaving it.
		const back = () => {
			if (stage === 0 || (!job.pick && stage === job.start)) return closePanel();
			reach = stage - 1;
			setStage(stage - 1);
		};
		const pick = () => {
			if (!shown.length) return;
			sel = (sel + 1) % shown.length;
			paintDrop();
		};
		const done = job.only ? "save" : "file";
		const panelHints = () => {
			if (stage === 0) {
				hint([["⏎", job.only ? (job.verb || "move here") : "file here", () => commit()]]
					.concat(job.only
						? [] : [["⇥", "add tags", () => { takeCollection(); setStage(1); }]])
					.concat([["↑↓", "pick", pick], ["Esc", "back", back]]));
			} else if (stage === 1) {
				const typed = !!tIn.value.trim();
				hint([["⏎", typed ? "add tag" : done,
					() => (typed ? takeTag() : commit())]]
					.concat(typed ? [["⇧⏎", "as new tag", () => takeTag(true)]] : [])
					.concat(!typed && tags.length
						? [["⌫", armed >= 0 ? "remove it" : "last tag", rubOut],
							["←/→", "pick tag", [() => walkTags(-1), () => walkTags(1)]]] : [])
					// ⇥ finishes the tag just as ⏎ does; it only earns a place in
					// the bar once the box is empty and it means something else.
					.concat(typed || job.only ? [] : [["⇥", "add note", () => setStage(2)]])
					.concat(job.only ? [] : [["⇧⇥", "back", () => setStage(0)]])
					.concat([["Esc", "cancel", back]]));
			} else if (!writing) {
				hint((noteAll ? [["←/→", "cards", [() => turnCard(-1), () => turnCard(1)]]] : [])
					.concat(notes.length > 1 ? [["↑↓", "browse", () => walkNotes(1)]] : [])
					.concat([["⏎", "new note", toBox], ["Esc", "back", back]])
					// Said once here, because a panel that swallows keys is what
					// every other panel does and there is nothing else to tell
					// you this one has stopped.
					.concat(noteAll ? [["r x m …", "card keys"]] : []));
			} else {
				// Nothing to click about a modifier: ⇧⏎ describes the key alone.
				hint([["⏎", done, () => commit()], ["⇧⏎", "newline"]]
					.concat(notes.length || job.browse || noteAll
						? [["↑", "notes", () => walkNotes(-1)]] : [])
					.concat(job.only ? [] : [["⇧⇥", "back", () => setStage(1)]])
					.concat([["Esc", "cancel", back]]));
			}
		};

		const setStage = (s) => {
			stage = Math.max(0, Math.min(2, s));
			reach = Math.max(reach, stage);
			armed = -1;
			// A job with one purpose shows one row: a note box does not want a
			// tag box sitting on top of it.
			tRow.style.display = (job.only ? stage === 1 : reach >= 1) ? "" : "none";
			nRow.style.display = (job.only ? stage === 2 : reach >= 2) ? "" : "none";
			cDrop.style.display = stage === 0 ? "" : "none";
			(stage === 0 ? cIn : stage === 1 ? tIn : writing ? nIn : nBody).focus();
			panelHints();
		};
		// Clicking straight into a box is the same as tabbing to it.
		[cIn, tIn, nIn].forEach((box, i) =>
			box.addEventListener("focus", () => {
				if (stage !== i) setStage(i);
				// Tab accepted a whole path into this box; typing over it should
				// search afresh rather than append to something that matches
				// nothing.
				if (box === cIn) cIn.select();
			}));

		const turnCard = (d) => {
			closePanel();
			return d < 0 ? prev() : next();
		};

		const closePanel = () => {
			if (!panel) return;
			noteGen++;
			if (cTimer) { safe(() => w.clearTimeout(cTimer)); cTimer = null; }
			if (tTimer) { safe(() => w.clearTimeout(tTimer)); tTimer = null; }
			shutPanel = null;
			followID = null;
			panel.remove();
			panel = null;
			cardHints();
			w.focus();
		};

		function commit() {
			if (cTimer) filter();
			const c = job.pick ? chosen() : null;
			if (job.pick && !c) return flash("Pick a collection first");
			const rest = splitTags(tIn.value);
			const finalTags = tags.concat(rest.done, rest.partial ? [rest.partial] : [])
				.filter((t, i, a) => t && a.indexOf(t) === i);
			const note = nIn.value.trim();
			closePanel();
			job.run(item, c, finalTags, note, dropOld);
		}

		// Keys inside the panel never reach the card handler: stopPropagation on
		// everything the panel handles, and plain typing has to stay plain.
		const panelKeys = (e) => {
			if (e.key === "Escape") {
				e.preventDefault(); e.stopPropagation();
				return back();
			}
			if (e.key === "Tab") {
				e.preventDefault(); e.stopPropagation();
				// A single-purpose panel has nowhere to tab to, but Tab still
				// finishes the tag you are part-way through typing.
				if (job.only) {
					if (stage === 1 && tIn.value.trim()) takeTag();
					return;
				}
				if (e.shiftKey) return setStage(stage - 1);
				// Tab takes the row you are on with you: the highlighted
				// collection, or the tag you are part-way through typing. Only an
				// empty tag box means you are done here and want the note.
				if (stage === 0) { if (cTimer) filter(); takeCollection(); }
				if (stage === 1 && tIn.value.trim()) return takeTag();
				return setStage(stage + 1);
			}
			// The panel is where N lives while it is on: there is no bare card to
			// press it on. Only from the reading side — in the box it is a letter.
			if (stage === 2 && !writing && e.key === "N") {
				e.preventDefault(); e.stopPropagation();
				return doNoteAll();
			}
			// With N on the panel is not something you opened, it is what the
			// window looks like — so the arrows go on meaning what they mean on
			// a card, and the notes come back on the one you land on.
			if (stage === 2 && !writing && noteAll
				&& (e.key === "ArrowLeft" || e.key === "ArrowRight")) {
				e.preventDefault(); e.stopPropagation();
				return turnCard(e.key === "ArrowLeft" ? -1 : 1);
			}
			// Only with the box empty: with anything in it, these are editing.
			if (stage === 1 && !tIn.value && tags.length) {
				if (e.key === "Backspace" || (e.key === "Delete" && armed >= 0)) {
					e.preventDefault(); e.stopPropagation();
					return rubOut();
				}
				if (e.key === "ArrowLeft" || e.key === "ArrowRight") {
					e.preventDefault(); e.stopPropagation();
					return walkTags(e.key === "ArrowLeft" ? -1 : 1);
				}
			}
			if (e.key === "Enter") {
				if (stage === 2 && e.shiftKey) return; // newline in the note
				e.preventDefault(); e.stopPropagation();
				// In the tag box a bare Enter finishes a tag — the highlighted
				// suggestion if there is one — and Shift+Enter takes the words as
				// typed instead. An empty box means you are done tagging.
				if (stage === 1 && tIn.value.trim()) return takeTag(e.shiftKey);
				// Reading, not writing: Enter is the way to the box.
				if (stage === 2 && !writing) return toBox();
				return commit();
			}
			if (e.key === "ArrowDown" || e.key === "ArrowUp") {
				const d = e.key === "ArrowDown" ? 1 : -1;
				if (stage === 0) {
					e.preventDefault(); e.stopPropagation();
					if (cTimer) filter();
					if (!shown.length) return;
					sel = (sel + d + shown.length) % shown.length;
					return paintDrop();
				}
				if (stage === 1) {
					if (tTimer) paintTagDrop();
					if (tShown.length) {
						e.preventDefault(); e.stopPropagation();
						tSel = (tSel + d + tShown.length) % tShown.length;
						return paintTagDrop();
					}
				}
				if (stage === 2 && (notes.length || job.browse || noteAll)
					&& (!writing || (d < 0 && !nIn.selectionStart && !nIn.selectionEnd))) {
					e.preventDefault(); e.stopPropagation();
					return walkNotes(d);
				}
				return; // note box: let the caret move
			}
			// Any other key means you have moved on from that chip.
			if (armed >= 0) { armed = -1; paintChips(); panelHints(); }
			// With N on, the panel is what the window looks like rather than
			// something you opened, so a key it has no use for belongs to the
			// card — r deals a random one, x trashes, m moves, exactly as they
			// would with no notes up. The panel is the one card's, and the key
			// may be about to change which card that is, so it closes first and
			// the event goes on to the card handler; noteFollow puts the notes
			// back, on whatever you land on or on the same card for the keys
			// that only look something up. Only while reading — in the box a
			// letter is a letter.
			if (stage === 2 && !writing && noteAll) {
				closePanel();
				w.setTimeout(noteFollow, 0);
				return;
			}
			e.stopPropagation(); // ordinary typing stays in the box
		};

		panel.addEventListener("keydown", panelKeys);
		cIn.addEventListener("input", () => {
			if (cTimer) { safe(() => w.clearTimeout(cTimer)); cTimer = null; }
			if (ordered.length > DEBOUNCE_ROWS) cTimer = w.setTimeout(filter, DEBOUNCE_MS);
			else filter();
		});
		// panelHints too: at this row the hint names what Enter will do with what
		// is in the box, and that changes with every keystroke.
		tIn.addEventListener("input", () => {
			tSel = 0;
			armed = -1;
			paintChips();
			panelHints();
			if (tTimer) { safe(() => w.clearTimeout(tTimer)); tTimer = null; }
			if (tagPool.length > DEBOUNCE_ROWS) tTimer = w.setTimeout(paintTagDrop, DEBOUNCE_MS);
			else paintTagDrop();
		});

		shutPanel = closePanel;
		filter();
		paintChips();
		paintTagDrop();
		paintNotes();
		setStage(job.start);
	}

	// --- card-level keys ---------------------------------------------------

	// build() runs again on reload, so without this the document collects a
	// handler per build and every copy fires — one arrow press would discard
	// two items. Kept on the window rather than in this scope: after a
	// reinstall the new sandbox still has to be able to unhook the old one.
	safe(() => { if (w._riffleKey) doc.removeEventListener("keydown", w._riffleKey); });
	const keyHandler = (e) => {
		if (panel || menu) {
			// Each handles its own keys — but only while the focus is inside it.
			// A Tab, a click that landed nowhere, a redraw underneath: the focus
			// wanders out, and then every key including Escape arrives here to be
			// dropped, leaving a window that answers only to the mouse. Escape
			// closes the thing that is up; anything else puts the focus back in
			// it, at the cost of the one keystroke that found the problem.
			const box = menu || panel;
			if (box && box.contains && box.contains(e.target)) return;
			e.preventDefault();
			if (e.key === "Escape") return menu ? closeFeeds() : (shutPanel && shutPanel());
			return safe(() => (box.querySelector("input, textarea") || box).focus());
		}
		// Typing in the end screen's note field is typing, not shortcuts. Enter
		// and Esc still mean what they mean here — they leave the field first,
		// then do it, and the note is already saved either way.
		if (e.target === noteInput && noteInput) {
			if (e.key !== "Enter" && e.key !== "Escape") return;
			noteInput.blur();
		}
		// The arrows, for a hand that would rather not leave the letters: [ and ]
		// under the right hand, q and e under the left. Both pairs were free —
		// a and d were not, a files on a collection deck — and a key that is
		// free needs no setting to turn it off. Handed back to this same
		// function as the arrow it stands for, so every branch below has one
		// kind of key to think about, the shifted pair that jumps a chunk of a
		// collection deck included. After the note field above, so a letter
		// typed into it is a letter.
		// Shifted, they jump a chunk of a collection deck, as the shifted arrows
		// do — which means taking the characters the shift actually produces:
		// "{" is what Shift+[ sends, and a handler waiting for "[" with a shift
		// flag would wait for ever.
		const LEFT = "[{qQ", RIGHT = "]}eE";
		if (e.key.length === 1 && (LEFT + RIGHT).includes(e.key)
			&& !e.metaKey && !e.ctrlKey && !e.altKey) {
			e.preventDefault();
			return keyHandler({
				key: LEFT.includes(e.key) ? "ArrowLeft" : "ArrowRight",
				// "{" carries no shift flag of its own on every layout, so the
				// character is the shift: either says "jump".
				shiftKey: e.shiftKey || "{}QE".includes(e.key),
				metaKey: e.metaKey,
				ctrlKey: e.ctrlKey,
				target: e.target,
				preventDefault: () => {},
			});
		}
		if (e.metaKey || e.ctrlKey) {
			if (e.key === "z") { e.preventDefault(); doUndo(); }
			// The shortcut every reader tries first.
			else if (e.key === "+" || e.key === "=") { e.preventDefault(); setScale(fontScale + SIZE_STEP); }
			else if (e.key === "-") { e.preventDefault(); setScale(fontScale - SIZE_STEP); }
			else if (e.key === "0") { e.preventDefault(); setScale(1); }
			return;
		}
		// Stopped by mistake: an arrow puts you back on the card you were on,
		// rather than acting on it sight unseen.
		if (ending && (e.key === "ArrowLeft" || e.key === "ArrowRight")) {
			e.preventDefault();
			ending = false;
			return render();
		}
		// Everything else that acts on a card would act on one you cannot see:
		// a stray 1 filed it, s skipped it, x trashed it.
		if (ending && !END_KEYS.has(e.key)) return;
		// A collection deck acts on different keys: the arrows only move through
		// it, and everything that changes an item says so by name.
		if (!isFeedMode()) {
			switch (e.key) {
				case "ArrowLeft": e.preventDefault();
					return e.shiftKey ? jump(cursor - CHUNK) : prev();
				case "ArrowRight": e.preventDefault();
					return e.shiftKey ? jump(cursor + CHUNK) : next();
				case "Home": e.preventDefault(); return jump(0);
				case "End": e.preventDefault(); return jump(ids.length - 1);
				case "m": e.preventDefault(); return openPanel(manageJob("move", current()));
				case "t": e.preventDefault(); return openPanel(manageJob("tags", current()));
				case "n": e.preventDefault(); return openNotes();
				case "N": e.preventDefault(); return doNoteAll();
				case "x": e.preventDefault(); return doTrash();
				case "p": e.preventDefault(); return doPreview();
				case "P": e.preventDefault(); return doPreviewAll();
				case "s": e.preventDefault(); return doDeep();
				case "a": e.preventDefault(); return openPanel(manageJob("add", current()));
				case "g": e.preventDefault(); return openJump();
				// r reloads the deck on the end screen; on a card it is random.
				case "r": if (cursor < ids.length) { e.preventDefault(); return doRandom(); } break;
				default: break;
			}
		}
		switch (e.key) {
			case "ArrowLeft": e.preventDefault(); doDiscard(); break;
			case "ArrowRight": e.preventDefault(); openPanel(); break;
			case "s": e.preventDefault(); doSkip(); break;
			case "u": e.preventDefault(); doUndo(); break;
			case "n": if (noteInput) { e.preventDefault(); noteInput.focus(); } break;
			case "+": case "=": e.preventDefault(); setScale(fontScale + SIZE_STEP); break;
			case "-": case "_": e.preventDefault(); setScale(fontScale - SIZE_STEP); break;
			case "0": e.preventDefault(); setScale(1); break;
			case "o": e.preventDefault(); openURL(); break;
			case "O": e.preventDefault(); showInLibrary(); break;
			case "F": e.preventDefault(); doRefetch(); break;
			case "G": e.preventDefault(); doGroup(); break;
			case "R": e.preventDefault(); doRefresh(); break;
			case "c": e.preventDefault(); openCopy(); break;
			case "f": e.preventDefault(); openFeeds(); break;
			// Shift is not always where ? is; / is the key under it either way.
			case "?": case "/": e.preventDefault(); openHelp(); break;
			case "r": if (cursor >= ids.length) { e.preventDefault(); reload().catch(oops); } break;
			case "Escape": e.preventDefault(); (ending ? w.close() : stop()); break;
			case "Enter":
				if (nextFeeds.length) { e.preventDefault(); goNext(); }
				else if (ending || cursor >= ids.length) { e.preventDefault(); w.close(); }
				break;
			case "ArrowDown": case "ArrowUp": {
				e.preventDefault();
				const d = e.key === "ArrowDown" ? 1 : -1;
				if (nextFeeds.length) {
					nextSel = (nextSel + d + nextFeeds.length) % nextFeeds.length;
					paintNext();
				}
				else cardBox.scrollBy({ top: 60 * d });
				break;
			}
			case " ":
				e.preventDefault();
				cardBox.scrollBy({ top: cardBox.clientHeight * (e.shiftKey ? -0.85 : 0.85) });
				break;
			default:
				if (e.key >= "1" && e.key <= "9") {
					e.preventDefault();
					fileRecent(Number(e.key));
				}
				break;
		}
	};
	// For a change that landed under the card: the deck's own render, minus the
	// moments when something else owns the screen.
	w._riffleRedraw = () => { if (!panel && !busy && !ending) render(); };
	w._riffleKey = keyHandler;
	doc.addEventListener("keydown", keyHandler);

	render();
	w.focus();
}

// --- plugin lifecycle ------------------------------------------------------

// What a row in the collections pane is. A menu gets the row it was opened on
// in its context; the toolbar button reads the one that is selected. Same
// question either way, so the same two predicates answer it.
const rowIsFeed = (row) => !!(row && row.isFeed && row.isFeed());
const rowIsCollection = (row) => !!(row && row.isCollection && row.isCollection());
const ctxRow = (ctx) => ((ctx && ctx.collectionTreeRows) || [])[0];
// The same array, asked for rather than handed over. Plural: the singular
// getCollectionTreeRow() was removed from Zotero and throws when called, which
// safe() turned into "nothing is selected" and quietly dealt every feed.
const paneRow = (window) => safe(() => window.ZoteroPane.getCollectionTreeRows(), [])[0];

// Is the row this menu was opened on a feed? Anything else — a collection, a
// library, the Feeds header — is not something to riffle.
const isFeedRow = (ctx) => rowIsFeed(ctxRow(ctx));
// A collection, rather than a feed, a saved search or a library root.
const isCollectionRow = (ctx) => rowIsCollection(ctxRow(ctx));

const BUTTON_ID = "feed-riffle-tb";

// One button, because there is only ever one thing you mean by it: the row the
// collections pane is on. A feed deals that feed, a collection deals that
// collection, and anything else — a library root, the Feeds header, a saved
// search, nothing at all — deals every feed, which is what Tools → Riffle Feeds
// does. Two buttons would have one of them greyed out most of the time.
function riffleSelected(window) {
	const row = paneRow(window);
	if (rowIsFeed(row)) return open(safe(() => row.ref.libraryID, null));
	if (rowIsCollection(row)) return openCollection(safe(() => row.ref.id, null));
	return open(null);
}

// Space on a row in Zotero's items list deals from that item — the Finder's
// gesture, on a list that is a pile of papers. Which deck it deals is the same
// question the toolbar button answers, and the item it lands on is the row you
// pressed it on.
function riffleItem(window, item) {
	// An attachment or a note is selected as often as the paper is; the deck is
	// made of top-level items either way.
	const top = safe(() => item.parentItem, null) || item;
	startAt = top.id;
	if (safe(() => top.isFeedItem, false)) return open(top.libraryID);
	const row = paneRow(window);
	if (rowIsCollection(row)) return openCollection(safe(() => row.ref.id, null));
	// Selected from a search, a library root or the trash: the row it was found
	// under is no deck, so deal the collection the item is actually in.
	const c = safe(() => top.getCollections(), [])[0];
	if (c) return openCollection(c);
	startAt = null;
	return safe(() => Services.prompt.alert(window, "Feed Riffle",
		"That item is not in a collection, so there is no deck to deal it from."));
}

// Capture, and only from the items tree: Space belongs to a text field while
// you are in one, and to Zotero's own list handling everywhere else. Off with
// a pref for anyone whose fingers already mean something by it.
function addSpaceKey(window) {
	removeSpaceKey(window);
	const onKey = (e) => {
		if (e.key !== " " || e.shiftKey || e.metaKey || e.ctrlKey || e.altKey) return;
		if (!prefOn(SPACE_PREF, true)) return;
		const el = window.document.activeElement;
		if (!el || !el.closest) return;
		// A space typed into the search box, a note or a field is a space.
		const tag = String(el.localName || "").toLowerCase();
		if (tag === "input" || tag === "textarea" || el.isContentEditable) return;
		// The tree's own id has changed between Zotero versions; the pane around
		// it has not, and the tree inside it is named after itself either way.
		if (!el.closest("#zotero-items-tree, [id^='item-tree']")) return;
		const item = safe(() => window.ZoteroPane.getSelectedItems(), [])[0];
		if (!item) return;
		e.preventDefault();
		e.stopPropagation();
		safe(() => riffleItem(window, item));
	};
	window.document.addEventListener("keydown", onKey, true);
	window._riffleSpace = onKey;
}

function removeSpaceKey(window) {
	safe(() => {
		if (window._riffleSpace) {
			window.document.removeEventListener("keydown", window._riffleSpace, true);
			window._riffleSpace = null;
		}
	});
}

// Zotero 7 has no toolbar API, so this is DOM: a XUL button next to New
// Collection, in front of the spacer that holds the search button to the right.
function addButton(window) {
	const doc = window.document;
	const bar = doc.getElementById("zotero-collections-toolbar");
	// Said out loud rather than returning quietly: a button that never appears
	// is otherwise indistinguishable from one that was never written.
	if (!bar) return oops(new Error("Feed Riffle: no collections toolbar to add a button to"));
	// An upgrade in place runs startup before the old sandbox is gone, so the
	// previous button may still be there. The id is how it is found again.
	removeButton(window);
	const b = doc.createXULElement("toolbarbutton");
	b.id = BUTTON_ID;
	b.className = "zotero-tb-button";
	b.setAttribute("tabindex", "-1");
	b.setAttribute("data-l10n-id", "feed-riffle-toolbar-button");
	// Zotero's own toolbar icons are context-filled SVGs that take the
	// toolbar's colour; ours is drawn in strokes, so it is the stroke that
	// follows. Without this it would be a black icon on a dark theme.
	b.style.listStyleImage = "url(" + rootURI + "toolbar.svg)";
	b.style.setProperty("-moz-context-properties", "stroke, stroke-opacity");
	b.style.stroke = "currentColor";
	b.addEventListener("command", () => safe(() => riffleSelected(window)));
	bar.insertBefore(b, bar.querySelector("spacer"));
}

function removeButton(window) {
	safe(() => {
		const b = window.document.getElementById(BUTTON_ID);
		if (b) b.remove();
	});
}

function startup({ id, rootURI: uri }) {
	rootURI = uri;
	closeOrphanWindows(); // left by a previous install of this plugin
	loadState();
	loadScale();
	menuID = Zotero.MenuManager.registerMenu({
		menuID: "feed-riffle",
		pluginID: id,
		target: "main/menubar/tools",
		menus: [
			{ menuType: "menuitem", l10nID: "feed-riffle-menu", onCommand: () => safe(() => open(null)) },
			{ menuType: "menuitem", l10nID: "feed-riffle-collections-menu",
				onCommand: () => safe(() => openSomeCollection()) },
		],
	});
	feedMenuID = Zotero.MenuManager.registerMenu({
		menuID: "feed-riffle-feed",
		pluginID: id,
		target: "main/library/collection",
		menus: [{
			menuType: "menuitem",
			l10nID: "feed-riffle-feed-menu",
			// "Riffle this feed" has nothing to say about a collection, so it is
			// only there on a feed. This target is registered without an event,
			// which is what makes Zotero run the hook on every popupshowing
			// rather than once when the item is built.
			onShowing: (ev, ctx) => safe(() => ctx.setVisible(isFeedRow(ctx))),
			// The row you right-clicked arrives in the menu's context.
			onCommand: (ev, ctx) => safe(() => {
				open(isFeedRow(ctx) ? ctx.collectionTreeRows[0].ref.libraryID : null);
			}),
		}, {
			menuType: "menuitem",
			l10nID: "feed-riffle-collection-menu",
			onShowing: (ev, ctx) => safe(() => ctx.setVisible(isCollectionRow(ctx))),
			onCommand: (ev, ctx) => safe(() => {
				if (isCollectionRow(ctx)) openCollection(ctx.collectionTreeRows[0].ref.id);
			}),
		}],
	});
	for (const w of Zotero.getMainWindows()) onMainWindowLoad({ window: w });
}

function onMainWindowLoad({ window }) {
	safe(() => window.MozXULElement.insertFTLIfNeeded("feed-riffle.ftl"));
	safe(() => addButton(window));
	safe(() => addSpaceKey(window));
}

// The window is going away, but an uninstall while it stays open is not — and
// that path goes through shutdown() below. Both have to take the button out.
function onMainWindowUnload({ window }) {
	removeButton(window);
	removeSpaceKey(window);
}

function shutdown() {
	if (menuID) safe(() => Zotero.MenuManager.unregisterMenu(menuID));
	if (feedMenuID) safe(() => Zotero.MenuManager.unregisterMenu(feedMenuID));
	menuID = feedMenuID = null;
	// The menus are Zotero's to take back; the button is ours, and a window
	// that outlives the plugin would otherwise keep a dead one.
	safe(() => {
		for (const w of Zotero.getMainWindows()) { removeButton(w); removeSpaceKey(w); }
	});
	if (win && !win.closed) { safe(() => saveState(win)); safe(() => win.close()); }
	clearSession();
	katexCache.clear();
}

function install() {}
function uninstall() {}

// node-only: lets test.js import the pure helpers; no-op inside Zotero.
if (typeof module !== "undefined") {
	module.exports = { score, rank, deLatex, splitAbstract, authorLine, shortDate,
		splitTags, splitMath, typography, paragraphs, abstractNode, unparse, unparserError, splitLinks, looksMarkup,
		looksLikeMath, fitsAsMath, normalizeColor, normalizeTex, refKeys, markClassMath, foldLibraryRows,
		heldPhrase, oldFate, importerCut, imgMath, fmtSpan, summaryLine, deckLine, seenLine, randomAhead,
		prefOn, copyChoices, makeKey, eatsTail, deckRows, isDeckHere, deckSift, deckKind, parseGroups, writeGroups, toggleGroup, linkKey, indexEntry, rereadSet, setReread,
		noteHTML, inlineNote, bankTime, endSitting, stat, statReset,
		makeLRU, canReadWholePDF, pushUndo, chunked, runPool };
}
