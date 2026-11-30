import { describe, expect, test } from "vitest";
import type { JSONContent } from "@tiptap/core";
import type { Token } from "marked";
import { lex, TABLE_CELL_BUDGET } from "../lib/markdown/lexer";
import { parse } from "../lib/markdown/parse";

/** Cells the lexer allocated: every row padded to the header width, in every
 *  container. */
function expandedCells(tokens: Token[]): number {
  let total = 0;
  for (const token of tokens) {
    if (token.type === "table" && "header" in token) {
      total += token.header.length * (token.rows.length + 1);
    }
    if ("tokens" in token && token.tokens) total += expandedCells(token.tokens);
    if ("items" in token) {
      for (const item of token.items) total += expandedCells(item.tokens);
    }
  }
  return total;
}

const quoted = (markdown: string) =>
  markdown
    .split("\n")
    .map((line) => `> ${line}`)
    .join("\n");

function rebuilt(markdown: string): string {
  const parsed = parse(markdown);
  return parsed.lead + parsed.blocks.map((block) => block.body + block.gap).join("");
}

const header = (columns: number) => "|" + " c |".repeat(columns);
const delimiter = (columns: number) => "|" + "---|".repeat(columns);
const rows = (count: number) => Array.from({ length: count }, (_, i) => `| ${i} |`).join("\n");

const table = (columns: number, body: number) =>
  `${header(columns)}\n${delimiter(columns)}\n${rows(body)}\n`;

describe("a table the lexer may expand", () => {
  const source = table(3, 2);

  test("keeps its header, rows and alignment", () => {
    const token = lex(source).find((candidate) => candidate.type === "table");
    if (!token || !("header" in token)) throw new Error("expected a table");
    expect(token.header).toHaveLength(3);
    expect(token.rows).toHaveLength(2);
  });

  test("is written back byte for byte", () => {
    expect(rebuilt(source)).toBe(source);
  });

  test("is recorded as a grid for the view to draw", () => {
    const parsed: JSONContent = parse(source).doc;
    expect(parsed.content?.[0]?.attrs?.table).toBe(true);
  });
});

describe("a table past the cell budget", () => {
  test("allocates no cells at all, however wide its header", () => {
    const source = table(1_600, 2_000);
    expect(Buffer.byteLength(source)).toBeLessThan(120_000);
    expect(expandedCells(lex(source))).toBe(0);
  });

  test("stays one literal block that is written back byte for byte", () => {
    const source = `# Note\n\n${table(1_600, 2_000)}`;
    const parsed = parse(source);
    expect(rebuilt(source)).toBe(source);
    expect(parsed.blocks).toHaveLength(2);
    expect(parsed.doc.content?.[1]?.type).toBe("rawBlock");
    expect(parsed.doc.content?.[1]?.attrs?.table).not.toBe(true);
  });

  test("gives the raw block view no table token to draw", () => {
    expect(lex(table(1_600, 2_000)).find((token) => token.type === "table")).toBeUndefined();
  });

  test("counts every table in one source against the same budget", () => {
    const columns = 100;
    const first = Math.floor(TABLE_CELL_BUDGET / columns) - 1;
    const tokens = lex(`${table(columns, first)}\n\n${table(columns, 1)}`);
    expect(tokens.filter((token) => token.type === "table")).toHaveLength(1);
    expect(tokens.map((token) => token.type)).toContain("tableOverBudget");
    expect(expandedCells(tokens)).toBeLessThanOrEqual(TABLE_CELL_BUDGET);
  });

  test("records only the tables the lexer allowed, so the view cannot re-budget per block", () => {
    const columns = 100;
    const first = Math.floor(TABLE_CELL_BUDGET / columns) - 1;
    const parsed = parse(`${table(columns, first)}\n\n${table(columns, 1)}`);
    expect(parsed.doc.content?.[0]?.attrs?.table).toBe(true);
    expect(parsed.doc.content?.[1]?.attrs?.table).not.toBe(true);
  });

  test("still expands a table that fits exactly", () => {
    const columns = 100;
    const body = Math.floor(TABLE_CELL_BUDGET / columns) - 1;
    const tokens = lex(table(columns, body));
    expect(expandedCells(tokens)).toBeLessThanOrEqual(TABLE_CELL_BUDGET);
    expect(tokens[0]?.type).toBe("table");
  });

  test("does not spend the budget on a table marked would refuse", () => {
    const refused = `${header(2)}\n${delimiter(3)}\n| 1 |\n`;
    const source = `${refused.repeat(5)}\n${table(100, 10)}`;
    expect(expandedCells(lex(refused))).toBe(0);
    expect(lex(source).find((token) => token.type === "table")).toBeDefined();
  });

  test("counts escaped pipes as marked does, so they cannot hide a wide table", () => {
    const wide = header(1_600).replace("| c |", "| c \\| d |");
    const source = `${wide}\n${delimiter(1_600)}\n${rows(2_000)}\n`;
    expect(expandedCells(lex(source))).toBe(0);
    const ordinary = `| a \\| b | c |\n|---|---|\n| 1 | 2 |\n`;
    expect(expandedCells(lex(ordinary))).toBe(4);
  });

  test.each(["<x ", "<not html ", "[a[b]: ", "--- ", "<"])(
    "does not let a table-shaped header prefix hide the table: %s",
    (prefix) => {
      const source = `${prefix} c |${" c |".repeat(1_599)}\n${delimiter(1_600)}\n${rows(2_000)}\n`;
      expect(expandedCells(lex(source))).toBe(0);
    },
  );

  test("leaves a fenced block that would exceed the budget to marked", () => {
    const columns = 30;
    const fenced = `\`\`\` |${" c |".repeat(columns - 1)}\n${delimiter(columns)}\n${rows(700)}\n\`\`\`\n`;
    expect((700 + 1) * columns).toBeGreaterThan(TABLE_CELL_BUDGET);
    expect(lex(fenced)[0]?.type).toBe("code");
  });

  test("leaves a list whose first line is also table-shaped to marked", () => {
    const listed = `- c |${" c |".repeat(1_599)}\n${delimiter(1_600)}\n${rows(2_000)}\n`;
    expect(lex(listed)[0]?.type).toBe("list");
    expect(expandedCells(lex(listed))).toBe(0);
  });

  test("leaves html and list blocks marked classifies earlier to marked", () => {
    const html = `<div> c |${" c |".repeat(1_599)}\n${delimiter(1_600)}\n${rows(2_000)}\n`;
    expect(lex(html)[0]?.type).toBe("html");
    const listed = `- item\n${delimiter(1_600)}\n${rows(2_000)}\n`;
    expect(expandedCells(lex(listed))).toBe(0);
  });

  test("keeps a container whose table is past the budget as literal text", () => {
    const source = `${quoted(table(1_600, 2_000))}\n`;
    const parsed = parse(source);
    expect(rebuilt(source)).toBe(source);
    expect(parsed.doc.content?.[0]?.type).toBe("rawBlock");
    expect(expandedCells(lex(source))).toBe(0);
  });
});
