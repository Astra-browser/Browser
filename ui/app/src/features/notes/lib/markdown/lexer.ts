import { Lexer, Marked, type Token, type TokenizerExtension } from "marked";

/** `[[target]]` and `[[target|alias]]`, as Obsidian and most Markdown note
 *  tools write links between notes. */
const wikiLink: TokenizerExtension = {
  name: "wikiLink",
  level: "inline",
  start: (source) => source.indexOf("[["),
  tokenizer(source) {
    const match = /^\[\[([^[\]\n|]+?)(?:\|([^[\]\n]+?))?\]\]/u.exec(source);
    if (!match) return undefined;
    return {
      type: "wikiLink",
      raw: match[0],
      target: match[1]!.trim(),
      alias: match[2]?.trim() ?? null,
    };
  },
};

/** Footnote references and definitions are kept verbatim; without these the
 *  lexer would read `[^1]` as a reference link. */
const footnoteReference: TokenizerExtension = {
  name: "footnoteReference",
  level: "inline",
  start: (source) => source.indexOf("[^"),
  tokenizer(source) {
    const match = /^\[\^[^\]\s]+\]/u.exec(source);
    return match ? { type: "footnoteReference", raw: match[0] } : undefined;
  },
};

const footnoteDefinition: TokenizerExtension = {
  name: "footnoteDefinition",
  level: "block",
  start: (source) => source.search(/^\[\^/mu),
  tokenizer(source) {
    const match = /^\[\^[^\]\s]+\]:[^\n]*(?:\n(?:[ \t]+[^\n]*|(?=\n[ \t]+\S)))*\n*/u.exec(source);
    return match ? { type: "footnoteDefinition", raw: match[0] } : undefined;
  },
};

/** Expanded table cells one source may produce. Marked pads every row to the
 *  header width before any caller sees it: 100 KB of input (a 1,600-column
 *  header over 2,000 one-cell rows) became 3.2M cells and +1.1 GB RSS here and
 *  +3.1 GB with the DOM live. 20,000 cells is 17 MiB and 10 ms, five times a
 *  large 10x200 note table. */
export const TABLE_CELL_BUDGET = 20_000;

/** Cells allowed to expand so far, keyed by lexer (marked hands each block
 *  extension a fresh `this`). */
const allowedCells = new WeakMap<object, number>();

/** Cheap prefix test for the second line, where a table's delimiter row sits. */
const DELIMITER_START = /^ {0,3}(?:\| *)?:?-+:?/u;

/** Block rules marked tests before tables, in its own order. The extension
 *  runs before all of them, so a source one of these claims is left to marked
 *  rather than claimed here. */
const EARLIER_BLOCK = [
  Lexer.rules.block.gfm.code,
  Lexer.rules.block.gfm.fences,
  Lexer.rules.block.gfm.heading,
  Lexer.rules.block.gfm.hr,
  Lexer.rules.block.gfm.blockquote,
  Lexer.rules.block.gfm.list,
  Lexer.rules.block.gfm.html,
  Lexer.rules.block.gfm.def,
];

function startsEarlierBlock(source: string): boolean {
  return EARLIER_BLOCK.some((rule) => {
    rule.lastIndex = 0;
    return rule.test(source);
  });
}

/** A table kept as literal source; not a marked token type, so `parse` keeps
 *  it as a raw block. */
type OverBudgetTable = { type: "tableOverBudget"; raw: string };

/** Cells of a header line, as marked's splitCells counts them: an escaped
 *  pipe does not separate cells, and blank edge segments do not count. */
function headerCells(line: string): number {
  const spaced = line.replace(/\|/gu, (match, offset: number, whole: string) => {
    let slashes = 0;
    for (let at = offset - 1; at >= 0 && whole[at] === "\\"; at -= 1) slashes += 1;
    return slashes % 2 === 1 ? match : " |";
  });
  const cells = spaced.split(" |");
  let count = cells.length;
  if (!cells[0]?.trim()) count -= 1;
  if (cells.length > 1 && !cells.at(-1)?.trim()) count -= 1;
  return count;
}

/** Delimiter columns, exactly as marked strips and splits them. */
function delimiterColumns(line: string): number {
  return line.replace(/^\||\| *$/gu, "").split("|").length;
}

/** What the built-in tokenizer would expand to, without expanding it. */
function tableLoad(source: string): { raw: string; cells: number } | null {
  const match = Lexer.rules.block.gfm.table.exec(source);
  if (!match) return null;
  const delimiter = match[2] ?? "";
  if (!/[:|]/u.test(delimiter)) return null;
  const columns = delimiterColumns(delimiter);
  // Marked refuses a header of any other width; such a block is a paragraph
  // and must not spend the budget.
  if (headerCells(match[1] ?? "") !== columns) return null;
  const rowText = match[3] ?? "";
  const rows = rowText.trim() ? rowText.replace(/\n[ \t]*$/u, "").split("\n").length : 0;
  return { raw: match[0], cells: (rows + 1) * columns };
}

/** A table past the budget stays one literal block of its own source, so the
 *  lexer never pads its rows and every byte is still editable. */
const boundedTable: TokenizerExtension = {
  name: "boundedTable",
  level: "block",
  tokenizer(source) {
    const newline = source.indexOf("\n");
    if (newline === -1) return undefined;
    if (startsEarlierBlock(source)) return undefined;
    if (!DELIMITER_START.test(source.slice(newline + 1))) return undefined;
    const table = tableLoad(source);
    if (!table) return undefined;
    const spent = allowedCells.get(this.lexer) ?? 0;
    if (spent + table.cells > TABLE_CELL_BUDGET) {
      const token: OverBudgetTable = { type: "tableOverBudget", raw: table.raw };
      return token;
    }
    allowedCells.set(this.lexer, spent + table.cells);
    return undefined;
  },
};

const marked = new Marked({
  gfm: true,
  extensions: [boundedTable, wikiLink, footnoteReference, footnoteDefinition],
});

export function lex(source: string): Token[] {
  return marked.lexer(source);
}
