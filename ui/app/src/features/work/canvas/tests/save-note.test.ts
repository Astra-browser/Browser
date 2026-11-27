/* This Source Code Form is subject to the terms of the Mozilla Public
 * License, v. 2.0. If a copy of the MPL was not distributed with this
 * file, You can obtain one at http://mozilla.org/MPL/2.0/. */

import { expect, test, vi } from "vitest";
import { WorkNotes } from "../../lib/work-notes";
import { mockCanvasDocs } from "../lib/mock-stream";
import { canvasNoteMarkdown, saveCanvasNote } from "../lib/save-note";

const docs = () => mockCanvasDocs();
const byKind = (kind: string) => docs().find((doc) => doc.kind === kind)!;

test("a document doc renders as its title plus its paragraphs", () => {
  const markdown = canvasNoteMarkdown(byKind("document"));
  expect(markdown).toContain("# Lisbon notes");
  expect(markdown).toContain("Three nights in Lisbon");
});

test("anything but a document has no Markdown to keep", () => {
  for (const kind of ["table", "chart", "diagram", "plan", "code"] as const) {
    expect(canvasNoteMarkdown(byKind(kind))).toBeNull();
  }
});

test("saving writes the Markdown once through WorkNotes, and never for other kinds", async () => {
  const notes = new WorkNotes();
  const save = vi.spyOn(notes, "save").mockResolvedValue("note-1");
  const document = byKind("document");
  await expect(saveCanvasNote(notes, document, document.id, null)).resolves.toBe("note-1");
  expect(save).toHaveBeenCalledExactlyOnceWith(document.id, canvasNoteMarkdown(document), null);
  const table = byKind("table");
  await expect(saveCanvasNote(notes, table, table.id, null)).resolves.toBeNull();
  expect(save).toHaveBeenCalledTimes(1);
});
