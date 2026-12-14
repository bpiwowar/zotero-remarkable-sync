// Pages inserted on the tablet have no PDF page behind them. When the
// `insertedPages` option is on, their ink goes to a companion PDF attached to
// the same item: one blank page per inserted page with ink, in tablet order,
// sized like the PDF page before it, with the ink as Zotero annotations.
// Pull only: Zotero edits on the companion are not sent to the tablet.

import { log, errMsg } from "../../utils/log";
import {
  orderedPageIds,
  pageSizeAt,
  pdfIndexByPageId,
  type PdfPageSize,
  type RmDocPage,
} from "../remarkable/annotations";
import type { DocumentContent } from "rmapi-js";
import { applyAnnotations, existingSig, zoteroDeletions } from "./annotations";
import type { InsertedPagesState } from "./state";

const IO = globalThis as any;

/** Title of the companion attachment. */
export const INSERTED_TITLE = "reMarkable inserted pages";

/** A PDF of blank pages with the given sizes (PDF points). */
export function blankPdf(sizes: PdfPageSize[]): Uint8Array {
  const num = (x: number) => String(Number(x.toFixed(3)));
  const objects = [
    "<< /Type /Catalog /Pages 2 0 R >>",
    `<< /Type /Pages /Kids [${sizes.map((_, i) => `${i + 3} 0 R`).join(" ")}] /Count ${sizes.length} >>`,
    ...sizes.map(
      (s) =>
        `<< /Type /Page /Parent 2 0 R /MediaBox [0 0 ${num(s.width)} ${num(s.height)}] /Resources << >> >>`,
    ),
  ];
  // ASCII only: string lengths are byte offsets
  let out = "%PDF-1.4\n";
  const offsets: number[] = [];
  objects.forEach((body, i) => {
    offsets.push(out.length);
    out += `${i + 1} 0 obj\n${body}\nendobj\n`;
  });
  const xref = out.length;
  out += `xref\n0 ${objects.length + 1}\n0000000000 65535 f \n`;
  for (const o of offsets) out += `${String(o).padStart(10, "0")} 00000 n \n`;
  out += `trailer\n<< /Size ${objects.length + 1} /Root 1 0 R >>\nstartxref\n${xref}\n%%EOF\n`;
  return new TextEncoder().encode(out);
}

/**
 * The size of each inserted page: that of the PDF page before it on the
 * tablet (the first PDF page for pages inserted before any).
 */
export function insertedPageSizes(
  content: DocumentContent | null,
  pageUuids: string[],
  sizes: PdfPageSize[],
): PdfPageSize[] {
  const ids = orderedPageIds(content);
  const indexOf = pdfIndexByPageId(content, ids);
  const before = new Map<string, number>();
  let last = 0;
  for (const id of ids) {
    const idx = indexOf.get(id);
    if (idx === undefined) before.set(id, last);
    else last = idx;
  }
  return pageUuids.map((id) => {
    const { width, height } = pageSizeAt(sizes, before.get(id) ?? 0);
    return { width, height };
  });
}

function liveItem(libraryID: number, key?: string): Zotero.Item | null {
  if (!key) return null;
  const item = Zotero.Items.getByLibraryAndKey(libraryID, key);
  return item ? (item as Zotero.Item) : null;
}

/** Create the companion attachment next to `att`. */
async function createCompanion(
  att: Zotero.Item,
  bytes: Uint8Array,
): Promise<Zotero.Item> {
  const dir = await IO.IOUtils.createUniqueDirectory(
    IO.PathUtils.tempDir,
    "remarkable-inserted",
  );
  const file = IO.PathUtils.join(
    dir,
    (Zotero.File as any).getValidFileName(`${INSERTED_TITLE}.pdf`),
  );
  try {
    await IO.IOUtils.write(file, bytes);
    return await (Zotero.Attachments as any).importFromFile({
      file,
      title: INSERTED_TITLE,
      contentType: "application/pdf",
      ...(att.parentItemID
        ? { parentItemID: att.parentItemID }
        : { libraryID: att.libraryID }),
    });
  } finally {
    await IO.IOUtils.remove(dir, { recursive: true, ignoreAbsent: true });
  }
}

/** Replace the companion's PDF when its pages changed. */
async function rewriteCompanion(
  item: Zotero.Item,
  bytes: Uint8Array,
): Promise<void> {
  const path = await item.getFilePathAsync();
  if (!path) throw new Error("the inserted pages PDF file is missing");
  await IO.IOUtils.write(path, bytes);
}

export interface InsertedResult {
  state: InsertedPagesState;
  added: number;
  removed: number;
}

/**
 * Mirror the ink of the inserted pages to the companion PDF of `att`
 * (created when needed, moved to the trash when no inserted page has ink and
 * nothing else is on it). A companion the user moved to the trash is left
 * alone.
 */
export async function syncInsertedPages(
  att: Zotero.Item,
  prev: InsertedPagesState | undefined,
  version: string,
  pages: { pageUuid: string; page: RmDocPage["page"] }[],
  content: DocumentContent | null,
  sizes: PdfPageSize[],
  groupGap: number,
): Promise<InsertedResult> {
  const libraryID = att.libraryID;
  let item = liveItem(libraryID, prev?.key);
  // Companion deleted for good: start over (its annotations are gone with
  // it, not deleted one by one by the user)
  if (!item) prev = undefined;
  const name = `"${att.getField("title")}"`;
  if (item?.deleted) {
    log(`inserted pages: ${name}: companion PDF in the trash, left alone`);
    return { state: { ...prev, version }, added: 0, removed: 0 };
  }

  const pageSizes = insertedPageSizes(
    content,
    pages.map((p) => p.pageUuid),
    sizes,
  );
  const layout = JSON.stringify(pageSizes.map((s) => [s.width, s.height]));
  const deletedSigs = prev ? zoteroDeletions(prev, libraryID) : [];

  if (!pages.length) {
    if (!item) return { state: { version }, added: 0, removed: 0 };
    // Remove our annotations; trash the PDF unless the user annotated it.
    const r = await applyAnnotations(item, [], [], prev?.annotationKeys ?? []);
    const others = item.getAnnotations().length;
    if (!others) {
      item.deleted = true;
      await item.saveTx();
      log(`inserted pages: ${name}: no ink left, companion PDF trashed`);
      return { state: { version }, added: 0, removed: r.removed };
    }
    return {
      state: { ...prev, version, annotationKeys: r.keys, deletedSigs },
      added: 0,
      removed: r.removed,
    };
  }

  const bytes = blankPdf(pageSizes);
  if (!item) {
    item = await createCompanion(att, bytes);
    log(`inserted pages: ${name}: companion PDF created (${pages.length} p.)`);
  } else if (layout !== prev?.layout) {
    await rewriteCompanion(item, bytes);
    log(`inserted pages: ${name}: companion PDF now ${pages.length} page(s)`);
  }

  const result = await applyAnnotations(
    item,
    pages.map((p, i) => ({ ...p, pdfPageIndex: i })),
    pageSizes,
    prev?.annotationKeys ?? [],
    deletedSigs,
    [],
    { groupGap },
  );
  const annotationSigs: Record<string, string> = {};
  for (const key of result.keys) {
    const a = liveItem(libraryID, key);
    const sig = a && existingSig(a);
    if (sig) annotationSigs[key] = sig;
  }
  return {
    state: {
      key: item.key,
      version,
      layout,
      annotationKeys: result.keys,
      annotationSigs,
      deletedSigs,
    },
    added: result.added,
    removed: result.removed,
  };
}

/** Erase the companion's pulled annotations; returns how many. */
export async function clearInserted(
  libraryID: number,
  state: InsertedPagesState | undefined,
): Promise<number> {
  let removed = 0;
  for (const key of state?.annotationKeys ?? []) {
    const a = liveItem(libraryID, key);
    if (!a) continue;
    try {
      await a.eraseTx();
      removed++;
    } catch (e) {
      log(`inserted pages: could not erase ${key}: ${errMsg(e)}`);
    }
  }
  return removed;
}
