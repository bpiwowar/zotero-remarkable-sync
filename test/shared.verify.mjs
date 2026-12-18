// Multi-computer sync building blocks: Zotero keys as author uuids, items
// written under their own author, and the shared state note round-trip.
//
// Run via `npm run test:shared` (bundles first).

import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { fileURLToPath } from "node:url";
import { dirname, join } from "node:path";

const root = join(dirname(fileURLToPath(import.meta.url)), "..");
const { keyToUuid, uuidToKey, keyedAuthors } = await import(
  join(root, ".scaffold/zkey.mjs")
);
const { parseRmPage, initAnnotations } = await import(
  join(root, ".scaffold/annotations.mjs")
);
initAnnotations(
  new Uint8Array(
    readFileSync(
      join(
        root,
        "node_modules/remarkable-annotations/remarkable_annotations_wasm_bg.wasm",
      ),
    ),
  ),
);
const { rebuildPage, blankStructure } = await import(
  join(root, ".scaffold/annotations.mjs")
);
const { noteWith, parseNote } = await import(join(root, ".scaffold/state.mjs"));

// --- keys <-> uuids ---------------------------------------------------------
for (const key of [
  "ABCD2345",
  "22222222",
  "ZZZZZZZZ",
  "N7QK3XPM",
  "IIIIIIII",
]) {
  const uuid = keyToUuid(key);
  assert.match(uuid, /^7a6f7472-656d-8000-8000-[0-9a-f]{12}$/);
  assert.equal(uuidToKey(uuid), key);
}
assert.equal(keyToUuid("abcd2345"), null, "lower case is not a Zotero key");
assert.equal(keyToUuid("ABCD1234"), null, "1 is not in the alphabet");
assert.equal(keyToUuid("ABCDO234"), null, "O is not in the alphabet");
assert.equal(uuidToKey("d01ed883-3136-815b-9290-e1c9f940f74e"), null);
assert.equal(uuidToKey("79736d72-636e-1000-8000-000000000001"), null);

// --- items under their own author ------------------------------------------
const blank = blankStructure();
const stroke = (y) => ({
  tool: 17,
  colorIndex: 0,
  thickness: 2,
  pointWidth: 16,
  isHighlighter: false,
  points: [
    { x: 0, y },
    { x: 10, y: y + 1 },
  ],
});
const register = new Map([
  [2, keyToUuid("ABCD2345")],
  [3, keyToUuid("WXYZ6789")],
]);
const out = rebuildPage(
  blank.structure,
  [stroke(1), stroke(2)],
  [],
  new Set(),
  {
    ...blank,
    authors: [2, 3],
    register,
  },
);
assert.deepEqual(
  out.ids.map((i) => i.part1),
  [2, 3],
);
assert.ok(
  out.ids.every((i) => i.part2 >= blank.startCounter),
  "counters above the page's",
);
const page = parseRmPage(out.bytes);
const byAuthor = keyedAuthors(page.authors);
assert.equal(byAuthor.get(2), "ABCD2345");
assert.equal(byAuthor.get(3), "WXYZ6789");
assert.equal(page.authors.get(blank.author), blank.authors.get(blank.author));
assert.deepEqual(
  page.strokes.map((s) => byAuthor.get(s.ids[0].part1)),
  ["ABCD2345", "WXYZ6789"],
);
// A later rewrite reuses the registered authors and counts above every item.
const again = rebuildPage(out.bytes, [stroke(3)], [], new Set(), {
  layerId: page.layerId,
  lastItemId: page.lastItemId,
  author: blank.author,
  startCounter: page.maxCounter + 1,
  authors: [3],
});
const page2 = parseRmPage(again.bytes);
assert.equal(page2.authors.size, 3);
assert.equal(again.ids[0].part1, 3);
assert.ok(again.ids[0].part2 > page.maxCounter);

// --- shared state note (in the attachment's own note) -----------------------
const { encodePayload, decodePayload, parseBlock } = await import(
  join(root, ".scaffold/state.mjs")
);
const record = {
  docId: "00000000-0000-4000-8000-000000000001",
  docHash: "h",
  fileHash: "f",
  visibleName: 'A <title> & "quotes" — ünïcode',
  lastPushed: 1,
  annotationKeys: ["AAAAAAAA"],
  annotationSigs: { AAAAAAAA: "highlight|0|10|20|some text" },
};
const p = { key: "ATTKEY23", record };

// The payload is Braille only: no typed query can match it.
const payload = await encodePayload(p);
assert.match(payload, /^[\u2800-\u28ff]+$/);
assert.ok(!/highlight|page|[a-z]{3}/i.test(payload));
assert.deepEqual(await decodePayload(payload), p);
assert.equal(await decodePayload(payload.slice(0, -5)), null, "truncated");
assert.equal(await decodePayload("remarkableSync"), null);

// A blank note gets just our block.
const fresh = await noteWith("", p);
assert.match(fresh, /Do not edit below this line/);
assert.deepEqual(await parseBlock(fresh), p);
assert.deepEqual(await parseNote(fresh), record);

// The user's text is kept, before our block, inside the editor's wrapper.
const user =
  '<div data-schema-version="9"><p>My own note on this PDF.</p></div>';
const both = await noteWith(user, p);
assert.ok(both.startsWith('<div data-schema-version="9"><p>My own note'));
assert.ok(both.endsWith("</pre></div>"));
assert.deepEqual(await parseNote(both), record);

// Text typed before and after the block stays in place on update.
const around = both.replace("</pre></div>", "</pre><p>Typed after.</p></div>");
const changed = { key: p.key, record: { ...record, docHash: "h2" } };
const updated = await noteWith(around, changed);
assert.equal((updated.match(/<pre>/g) ?? []).length, 1);
assert.equal((updated.match(/<h2>/g) ?? []).length, 1);
assert.ok(updated.indexOf("My own note") < updated.indexOf("<h2>"));
assert.ok(updated.indexOf("</pre>") < updated.indexOf("Typed after."));
assert.deepEqual(await parseBlock(updated), changed);

// Removing gives the user's text back; nothing left means an empty note.
assert.equal(await noteWith(both, null), user);
assert.equal(
  await noteWith(around, null),
  '<div data-schema-version="9"><p>My own note on this PDF.</p><p>Typed after.</p></div>',
);
assert.equal(await noteWith(fresh, null), "", "nothing left: empty note");

// As the note editor may rewrite it: <code> inside <pre>, line breaks.
const edited = both
  .replace("<pre>", '<pre class="x"><code>')
  .replace("</pre>", "</code></pre>")
  .replace(/(<code>[\u2800-\u28ff]{40})/, "$1\n");
assert.deepEqual(await parseNote(edited), record);
assert.equal(await noteWith(edited, null), user);
assert.equal(await parseNote("<p>remarkable sync is mentioned</p>"), null);

console.log("✓ shared sync: key uuids, keyed authors, state note");

// --- Grouping pen strokes into one ink annotation ---------------------------
const { groupStrokes } = await import(join(root, ".scaffold/strokes.mjs"));
const pen = (x, y, style = "pen", author = 1) => ({
  style,
  author,
  path: [x, y, x + 5, y + 2], // a short stroke
});
// A word: letters a few points apart, drawn one after the other.
assert.deepEqual(
  groupStrokes([pen(100, 100), pen(108, 100), pen(116, 101)], 12),
  [[0, 1, 2]],
);
// Far apart, another pen or colour, another author: separate annotations.
assert.deepEqual(groupStrokes([pen(100, 100), pen(300, 400)], 12), [[0], [1]]);
assert.deepEqual(groupStrokes([pen(100, 100), pen(104, 100, "red")], 12), [
  [0],
  [1],
]);
assert.deepEqual(groupStrokes([pen(100, 100), pen(104, 100, "pen", 2)], 12), [
  [0],
  [1],
]);
// Close to any stroke of the group (not only the last one): a dot or a cross
// added over an earlier letter joins.
assert.deepEqual(
  groupStrokes([pen(100, 100), pen(140, 100), pen(102, 90)], 12),
  [[0], [1], [2]],
  "a group is closed once a stroke starts another one",
);
assert.deepEqual(
  groupStrokes([pen(100, 100), pen(110, 100), pen(102, 90)], 12),
  [[0, 1, 2]],
);
// Something else drawn in between (null) ends the group.
assert.deepEqual(groupStrokes([pen(100, 100), null, pen(104, 100)], 12), [
  [0],
  [2],
]);
// Gap 0: grouping off.
assert.deepEqual(groupStrokes([pen(100, 100), pen(101, 100)], 0), [[0], [1]]);
console.log("✓ stroke grouping");

// --- reMarkable pages -> PDF pages ----------------------------------------
const { pdfIndexByPageId } = await import(
  join(root, ".scaffold/annotations.mjs")
);
const cpage = (id, redir) => ({
  id,
  idx: { timestamp: "1:1", value: id },
  ...(redir === undefined ? {} : { redir: { timestamp: "1:2", value: redir } }),
});
// Blank pages inserted on the tablet (no redir) have no PDF page, and the
// pages after them keep theirs; a stale redirectionPageMap is ignored.
assert.deepEqual(
  [
    ...pdfIndexByPageId({
      cPages: {
        pages: [cpage("a", 0), cpage("x"), cpage("b", 1), cpage("c", 2)],
      },
      redirectionPageMap: [0, 1, 2, 3],
    }),
  ],
  [
    ["a", 0],
    ["b", 1],
    ["c", 2],
  ],
);
// Older firmware: -1 in redirectionPageMap marks an inserted page.
assert.deepEqual(
  [
    ...pdfIndexByPageId({
      pages: ["a", "x", "b"],
      redirectionPageMap: [0, -1, 1],
    }),
  ],
  [
    ["a", 0],
    ["b", 1],
  ],
);
console.log("✓ PDF page of each reMarkable page");

// --- companion PDF for pages inserted on the tablet ------------------------
const { blankPdf, insertedPageSizes } = await import(
  join(root, ".scaffold/inserted.mjs")
);
const { readPdfPageSizes } = await import(
  join(root, ".scaffold/annotations.mjs")
);
const blankSizes = [
  { width: 612, height: 792 },
  { width: 595.276, height: 841.89 },
];
assert.deepEqual(
  readPdfPageSizes(blankPdf(blankSizes)).map((s) => [s.width, s.height]),
  [
    [612, 792],
    [595.276, 841.89],
  ],
);
// Each inserted page is sized like the PDF page before it (the first one
// when inserted before any).
assert.deepEqual(
  insertedPageSizes(
    {
      cPages: {
        pages: [cpage("x0"), cpage("a", 0), cpage("x1"), cpage("b", 1)],
      },
    },
    ["x0", "x1"],
    [
      { width: 100, height: 200, x0: 5, y0: 5 },
      { width: 300, height: 400 },
    ],
  ),
  [
    { width: 100, height: 200 },
    { width: 100, height: 200 },
  ],
);
console.log("✓ inserted pages PDF");

// --- ink merged in Zotero from pulled fragments (#15) -----------------------
const { matchMergedInk } = await import(join(root, ".scaffold/merge.mjs"));
const cand = (id, x, color = "#000000") => ({
  id,
  path: [x, 10, x + 1.234567, 12],
  color,
});
const pool = [cand("1,5", 10), cand("1,6", 20), cand("1,7", 30, "#ff2020")];
// Every path is a candidate's, with coordinates rounded on the way.
assert.deepEqual(
  matchMergedInk(
    [
      [20, 10, 21.235, 12],
      [10, 10, 11.235, 12],
    ],
    "#000000",
    pool,
  ),
  ["1,6", "1,5"],
);
// A path drawn in Zotero, or moved, is not.
assert.equal(
  matchMergedInk(
    [
      [10, 10, 11.234567, 12],
      [50, 50, 60, 60],
    ],
    "#000000",
    pool,
  ),
  null,
);
assert.equal(
  matchMergedInk([[10.5, 10, 11.734567, 12]], "#000000", pool),
  null,
);
// Another colour is not the same ink.
assert.equal(matchMergedInk([[30, 10, 31.234567, 12]], "#000000", pool), null);
assert.deepEqual(matchMergedInk([[30, 10, 31.234567, 12]], "#FF2020", pool), [
  "1,7",
]);
// One stroke per path: a duplicated path does not match twice.
assert.equal(
  matchMergedInk([pool[0].path, pool[0].path], "#000000", pool),
  null,
);
assert.equal(matchMergedInk([], "#000000", pool), null);
console.log("✓ merged ink");
