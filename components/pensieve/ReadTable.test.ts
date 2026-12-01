import { createElement } from "react";
import { renderToStaticMarkup } from "react-dom/server";
import { describe, expect, it } from "vitest";
import { AIE_MATERIALS } from "@/lib/__fixtures__/aiEngineeringPlan";
import type { Material, PracticeItem } from "@/lib/schemas/material";
import { LISTED_PROBLEMS, PROBLEM_ITEMS } from "@/lib/__fixtures__/problemList";
import { SECTIONED_DAY, SECTIONED_ESSAY } from "@/lib/__fixtures__/sectionedEssay";
import { budgetLine, byTier, chapterLabel, coverPracticeRows, DoRows, groupLine, groupReadRows, itemLabel, minutesOver, partLabel, practiceRowsFor, practiceSourceLabel, ReadRows, readRowsFor, ReadTable, rowBrief, rowHref } from "./ReadTable";

describe("readRowsFor", () => {
  it("fills chapter, activity and a key per row", () => {
    const byId = new Map(AIE_MATERIALS.map((m) => [m.id, m]));
    const rows = readRowsFor(
      [
        { id: "aie", tier: "must", minutes: 35, note: "Post-Training; Sampling", chapter: 2 },
        { id: "aie", tier: "should", minutes: 20, note: null, chapter: 1, activity: "review" },
        { id: "evals", tier: "should", minutes: 79, note: null },
      ],
      byId,
    );
    expect(rows.map((r) => [r.key, r.activity, r.chapter?.title ?? null])).toEqual([
      ["aie#2", "read", "Understanding Foundation Models"],
      ["aie#1", "review", "Introduction to Building AI Applications with Foundation Models"],
      ["evals#0", "read", null],
    ]);
    expect(chapterLabel(rows[0].chapter!)).toBe("Ch. 2 Understanding Foundation Models");
    expect(chapterLabel({ ...rows[0].chapter!, n: null })).toBe("Understanding Foundation Models");
  });
  it("keys two rows of one material uniquely, leaving the first key as it was", () => {
    const byId = new Map(AIE_MATERIALS.map((m) => [m.id, m]));
    const rows = readRowsFor(
      [
        { id: "evals", tier: "must", minutes: 30, note: "first pass" },
        { id: "evals", tier: "must", minutes: 30, note: "second pass" },
        { id: "aie", tier: "should", minutes: 20, note: null, chapter: 1 },
      ],
      byId,
    );
    expect(rows.map((r) => r.key)).toEqual(["evals#0", "evals#0#2", "aie#1"]);
    expect(new Set(rows.map((r) => r.key)).size).toBe(rows.length);
  });
  it("names the part as a phrase: the chapter, or a review of it", () => {
    const byId = new Map(AIE_MATERIALS.map((m) => [m.id, m]));
    const [read, review, whole, wholeReview] = readRowsFor(
      [
        { id: "aie", tier: "must", minutes: 35, note: null, chapter: 2 },
        { id: "aie", tier: "should", minutes: 20, note: null, chapter: 2, activity: "review" },
        { id: "evals", tier: "should", minutes: 79, note: null },
        { id: "evals", tier: "should", minutes: 20, note: null, activity: "review" },
      ],
      byId,
    );
    expect(partLabel(read)).toBe("Ch. 2 Understanding Foundation Models");
    expect(partLabel(review)).toBe("Review of Ch. 2 Understanding Foundation Models");
    expect(partLabel(whole)).toBeNull();
    expect(partLabel(wholeReview)).toBe("Review");
  });
});

describe("row order", () => {
  it("shows must rows before should rows, keeping the plan's order within a tier", () => {
    const byId = new Map(AIE_MATERIALS.map((m) => [m.id, m]));
    const rows = readRowsFor(
      [
        { id: "aie", tier: "should", minutes: 50, note: null, chapter: 2, activity: "review" },
        { id: "aie", tier: "must", minutes: 93, note: null, chapter: 3 },
        { id: "evals", tier: "should", minutes: 79, note: null },
        { id: "oaievals", tier: "must", minutes: 25, note: null },
      ],
      byId,
    );
    expect(rows.map((r) => r.key)).toEqual(["aie#3", "oaievals#0", "aie#2", "evals#0"]);
    expect([{ tier: "should" as const }, { tier: "must" as const }].sort(byTier).map((r) => r.tier)).toEqual(["must", "should"]);
  });
});

describe("a day's Read rows, one per source", () => {
  const byId = new Map([...AIE_MATERIALS, SECTIONED_ESSAY].map((m) => [m.id, m]));

  it("makes one row of a source's chapters, in place of the first, with their minutes added up", () => {
    const groups = groupReadRows(readRowsFor(SECTIONED_DAY, byId));
    expect(groups.map((g) => [g.material.id, g.rows.length, g.minutes])).toEqual([
      ["senior", 9, 9],
      ["aie", 1, 32],
    ]);
    expect(new Set(groups.map((g) => g.key)).size).toBe(groups.length);
  });

  it("keeps apart what differs in tier or activity, and a row that names no chapter", () => {
    const groups = groupReadRows(
      readRowsFor(
        [
          { id: "aie", tier: "must", minutes: 30, note: null, chapter: 1 },
          { id: "aie", tier: "should", minutes: 20, note: null, chapter: 2 },
          { id: "aie", tier: "must", minutes: 15, note: null, chapter: 3, activity: "review" },
          { id: "aie", tier: "must", minutes: 40, note: null, chapter: 4 },
          { id: "evals", tier: "must", minutes: 30, note: "first pass" },
          { id: "evals", tier: "must", minutes: 30, note: "second pass" },
        ],
        byId,
      ),
    );
    expect(groups.map((g) => [g.material.id, g.tier, g.activity, g.rows.map((r) => r.chapter?.n ?? r.note)])).toEqual([
      ["aie", "must", "read", [1, 4]],
      ["aie", "must", "review", [3]],
      ["evals", "must", "read", ["first pass"]],
      ["evals", "must", "read", ["second pass"]],
      ["aie", "should", "read", [2]],
    ]);
  });

  it("adds up only the minutes it has, and has none when no row does", () => {
    const groups = groupReadRows(
      readRowsFor(
        [
          { id: "aie", tier: "must", minutes: 30, note: null, chapter: 1 },
          { id: "aie", tier: "must", minutes: null, note: null, chapter: 2 },
          { id: "aie", tier: "should", minutes: null, note: null, chapter: 3 },
        ],
        byId,
      ),
    );
    expect(groups.map((g) => g.minutes)).toEqual([30, null]);
  });

  it("names a run of chapters by the book's numbers, an unnumbered list's by place, and each part's title after", () => {
    const line = (refs: Parameters<typeof readRowsFor>[0]) => groupReadRows(readRowsFor(refs, byId)).map(groupLine);
    const aie = (chapter: number, activity: "read" | "review" = "read") => ({ id: "aie", tier: "must" as const, minutes: 10, note: null, chapter, activity });
    expect(line([aie(1), aie(2), aie(3), aie(5)])).toEqual(["Ch. 1–3, 5 · Introduction to Building AI Applications with Foundation Models; Understanding Foundation Models; Evaluation Methodology; Prompt Engineering"]);
    expect(line([aie(3, "review"), aie(4, "review")])).toEqual(["Review of ch. 3–4 · Evaluation Methodology; Evaluate AI Systems"]);
    expect(line(SECTIONED_DAY.slice(0, 9))[0]).toMatch(/^Ch\. 1–9 · Why senior loops differ; Coding rounds; /);
  });

  it("names a single part as before, once when its note only repeats the chapter's title", () => {
    const line = (refs: Parameters<typeof readRowsFor>[0]) => groupReadRows(readRowsFor(refs, byId)).map(groupLine);
    expect(line([{ id: "aie", tier: "must", minutes: 35, note: "Post-Training; Sampling", chapter: 2 }])).toEqual(["Ch. 2 Understanding Foundation Models · Post-Training; Sampling"]);
    expect(line([{ id: "senior", tier: "must", minutes: 1, note: "coding rounds", chapter: 2 }])).toEqual(["Coding rounds"]);
    expect(line([{ id: "evals", tier: "must", minutes: 79, note: "whole essay" }])).toEqual(["whole essay"]);
    expect(line([{ id: "evals", tier: "must", minutes: 79, note: null }])).toEqual([null]);
  });

  it("shows a source read in parts once, with the part on a line of its own under it", () => {
    const html = renderToStaticMarkup(createElement(ReadRows, { rows: readRowsFor(SECTIONED_DAY, byId) })).replace(/<!-- -->/g, "");
    expect(html.match(/>Must</g)).toHaveLength(2);
    expect(html.match(/>Senior Software Engineer Interviews in 2026</g)).toHaveLength(1);
    expect(html).toContain(">9 min<");
    expect(html).toContain(">32 min<");
    // The title truncates on its own line, so a long one can never hide the part.
    expect(html).toMatch(/>Senior Software Engineer Interviews in 2026<\/a><\/span><span [^>]*>Ch\. 1–9 · Why senior loops differ; /);
    expect(html).toMatch(/>AI Engineering<\/a><\/span><span [^>]*>Ch\. 1 Introduction to Building AI Applications with Foundation Models · The Rise of AI Engineering</);
  });

  it("lists every part of a grouped row in its tooltip", () => {
    const html = renderToStaticMarkup(createElement(ReadRows, { rows: readRowsFor(SECTIONED_DAY.slice(0, 3), byId) }));
    expect(html).toContain('title="Why senior loops differ\nCoding rounds\nSystem design rounds"');
  });
});

describe("a grouped Read row keeps what each part says and where it is", () => {
  const aie = AIE_MATERIALS.find((m) => m.id === "aie")!;
  const chapter = (n: number | null, title: string) => ({ n, title, page: null, minutes: 10, sections: [] });
  /** The essay with each heading at its own anchor, as research gives a page's headings. */
  const LINKED: Material = { ...SECTIONED_ESSAY, id: "linked", toc: { ...SECTIONED_ESSAY.toc!, chapters: SECTIONED_ESSAY.toc!.chapters.map((c, i) => ({ ...c, url: `https://example.com/senior#s${i + 1}` })) } };
  /** A book whose list holds headings without numbers around its numbered chapters. */
  const MIXED: Material = { ...aie, id: "mixed", toc: { ...aie.toc!, chapters: [chapter(null, "Preface"), chapter(1, "Foundations"), chapter(2, "Storage"), chapter(null, "Appendix A"), chapter(null, "Appendix B")] } };
  const byId = new Map([...AIE_MATERIALS, SECTIONED_ESSAY, LINKED, MIXED].map((m) => [m.id, m]));
  const must = (id: string, chapter: number, note: string | null = null) => ({ id, tier: "must" as const, minutes: 10, note, chapter });
  const lines = (refs: Parameters<typeof readRowsFor>[0]) => groupReadRows(readRowsFor(refs, byId)).map(groupLine);

  it("links each part to its own page, and the source's title to the source", () => {
    const html = renderToStaticMarkup(createElement(ReadRows, { rows: readRowsFor([1, 2, 3].map((n) => must("linked", n)), byId) }));
    expect(html).toMatch(/href="https:\/\/example\.com\/senior"[^>]*>Senior Software Engineer Interviews in 2026</);
    for (const n of [1, 2, 3]) expect(html).toContain(`href="https://example.com/senior#s${n}"`);
    expect(html).toMatch(/>Ch\. 1–3 · <a [^>]*>Why senior loops differ<\/a>; <a [^>]*>Coding rounds<\/a>; /);
  });

  it("links no part inside a link", () => {
    const html = renderToStaticMarkup(createElement(ReadRows, { rows: readRowsFor([1, 2].map((n) => must("linked", n)), byId), link: false }));
    expect(html).not.toContain("<a ");
  });

  it("keeps a chapter whose note names part of it on a row of its own, so the note shows", () => {
    const groups = groupReadRows(readRowsFor([must("aie", 1), must("aie", 2, "Post-Training; Sampling"), must("aie", 3)], byId));
    expect(groups.map((g) => g.rows.map((r) => r.chapter!.n))).toEqual([[1, 3], [2]]);
    expect(groupLine(groups[1])).toBe("Ch. 2 Understanding Foundation Models · Post-Training; Sampling");
  });

  it("groups a chapter whose note only shortens its title, and leaves that note out", () => {
    // The drafter shortens a heading: "Index of topics" for "Index of system design topics".
    expect(lines([must("senior", 1, "Senior loops"), must("senior", 2, "coding rounds")])).toEqual(["Ch. 1–2 · Why senior loops differ; Coding rounds"]);
    expect(lines([must("senior", 1, "Senior loops")])).toEqual(["Why senior loops differ"]);
  });

  it("numbers a run by the book's numbered chapters only, and names the rest by their titles", () => {
    expect(lines([1, 2, 3].map((n) => must("mixed", n)))).toEqual(["Ch. 1–2 · Preface; Foundations; Storage"]);
    expect(lines([4, 5].map((n) => must("mixed", n)))).toEqual(["Appendix A; Appendix B"]);
  });
});

describe("rowBrief", () => {
  it("names the chapter by number and the sections after it; a whole resource by its title", () => {
    const byId = new Map(AIE_MATERIALS.map((m) => [m.id, m]));
    const [chapter, review, whole] = readRowsFor(
      [
        { id: "aie", tier: "must", minutes: 55, note: "The Rise of AI Engineering; Foundation Model Use Cases", chapter: 1 },
        { id: "aie", tier: "should", minutes: 20, note: "Modeling; Post-Training", chapter: 2, activity: "review" },
        { id: "evals", tier: "should", minutes: 79, note: "whole essay" },
      ],
      byId,
    );
    expect(rowBrief(chapter)).toEqual({ head: "Ch. 1", detail: "The Rise of AI Engineering; Foundation Model Use Cases" });
    expect(rowBrief(review)).toEqual({ head: "Review of ch. 2", detail: "Modeling; Post-Training" });
    expect(rowBrief(whole)).toEqual({ head: "AI Evals", detail: "whole essay" });
    expect(rowBrief({ ...chapter, chapter: { ...chapter.chapter!, n: null } })).toEqual({ head: "Introduction to Building AI Applications with Foundation Models", detail: "The Rise of AI Engineering; Foundation Model Use Cases" });
  });
});

describe("rowHref", () => {
  it("links a chapter row to the chapter's own page when the chapter has one", () => {
    const byId = new Map(AIE_MATERIALS.map((m) => [m.id, m]));
    const [chapter] = readRowsFor([{ id: "aie", tier: "must", minutes: 55, note: null, chapter: 1 }], byId);
    const withUrl = { ...chapter, chapter: { ...chapter.chapter!, url: "https://github.com/a/b/tree/main/week03" } };
    expect(rowHref(withUrl)).toBe("https://github.com/a/b/tree/main/week03");
  });
  it("links to the material's own page for a chapter without a url, and for a row with no chapter", () => {
    const byId = new Map(AIE_MATERIALS.map((m) => [m.id, m]));
    const [chapter, whole] = readRowsFor([{ id: "aie", tier: "must", minutes: 55, note: null, chapter: 1 }, { id: "evals", tier: "should", minutes: 79, note: null }], byId);
    expect(rowHref(chapter)).toBe(chapter.material.url);
    expect(rowHref({ ...whole, chapter: null })).toBe(whole.material.url);
  });
});

describe("budgetLine", () => {
  it("gives reading, practice and the budget as one line", () => {
    expect(budgetLine({ readingMinutes: 191, practiceMinutes: 169, budgetMinutes: 360 })).toBe("3 h 11 reading · 2 h 49 practice · 6 h");
  });
  it("says reading against the budget when the unit has no practice rows", () => {
    expect(budgetLine({ readingMinutes: 191, practiceMinutes: 0, budgetMinutes: 360 })).toBe("3 h 11 of 6 h reading");
  });
});

describe("minutesOver", () => {
  it("is over only past the tolerance the drafting checks accept, and then by the minutes past the budget", () => {
    // Six hours over five days is a 72-minute day; the checks accept up to 72 × 1.25 + 10 = 100 minutes.
    expect(minutesOver(100, 72)).toBe(0);
    expect(minutesOver(80, 72)).toBe(0);
    expect(minutesOver(101, 72)).toBe(29);
    expect(minutesOver(0, 0)).toBe(0);
  });
});

describe("practiceRowsFor", () => {
  const byId = new Map(AIE_MATERIALS.map((m) => [m.id, m]));
  it("keeps a source's row with its material and a generated row with none", () => {
    const rows = practiceRowsFor(
      [
        { format: "problem-set", id: "evals", task: "Problems 1-20", done: "checked against the solutions", minutes: 90, generated: false },
        { format: "design-exercise", id: null, task: "Design a rate limiter", done: "compared with the rubric", minutes: 50, generated: true },
      ],
      byId,
    );
    expect(rows.map((r) => [r.format, r.label, r.task, r.minutes, r.material?.id ?? null, r.generated])).toEqual([
      ["problem-set", "Problems", "Problems 1-20", 90, "evals", false],
      ["design-exercise", "Design", "Design a rate limiter", 50, null, true],
    ]);
    expect(new Set(rows.map((r) => r.key)).size).toBe(2);
  });
  it("links a generated recall row to the reading it was made from", () => {
    const [row] = practiceRowsFor([{ format: "recall", id: "aie", task: "20 questions", done: "checked against the reading", minutes: 60, generated: true }], byId);
    expect(row.material?.id).toBe("aie");
    expect(row.generated).toBe(true);
  });
  it("drops a row whose source is not in the list, and reads nothing from no rows", () => {
    expect(practiceRowsFor([{ format: "lab", id: "gone", task: "Lab 1", done: "the check passes", minutes: 30, generated: false }], byId)).toEqual([]);
    expect(practiceRowsFor(undefined, byId)).toEqual([]);
  });
});

describe("coverPracticeRows", () => {
  const practiceSource = { ...AIE_MATERIALS.find((m) => m.id === "evals")!, id: "drills", practice: { format: "problem-set" as const, items: 100, perItemMinutes: 10, minutes: null, answers: true } };
  const byId = new Map([...AIE_MATERIALS, practiceSource].map((m) => [m.id, m]));
  it("shows a split week's kept reservations as rows without a done line, skipping covers that carry no task", () => {
    const rows = coverPracticeRows(
      [
        { format: "problem-set", id: "drills", note: null, task: "Problems 1-20", minutes: 90 },
        { format: "mock", id: null, note: null, task: "Mock interview", minutes: 45 },
        { format: "lab", id: "drills", note: "ch. 2" },
      ],
      byId,
    );
    expect(rows.map((r) => [r.task, r.minutes, r.done, r.generated])).toEqual([
      ["Problems 1-20", 90, "", false],
      ["Mock interview", 45, "", true],
    ]);
  });
  it("marks a recall cover whose id is a reading as generated and keeps the reading", () => {
    const [row] = coverPracticeRows([{ format: "recall", id: "aie", note: null, task: "20 questions", minutes: 60 }], byId);
    expect(row.generated).toBe(true);
    expect(row.material?.id).toBe("aie");
  });
  it("marks a cover whose id is a practice source of its format as not generated", () => {
    const [row] = coverPracticeRows([{ format: "problem-set", id: "drills", note: null, task: "Problems 21-40", minutes: 30 }], byId);
    expect(row.generated).toBe(false);
    expect(row.material?.id).toBe("drills");
  });
  it("marks a recall cover whose id is a book that also serves as practice as generated from that reading", () => {
    const [row] = coverPracticeRows([{ format: "recall", id: "drills", note: null, task: "Questions on ch. 2", minutes: 30 }], byId);
    expect(row.generated).toBe(true);
    expect(row.material?.id).toBe("drills");
  });
});

describe("a listed item row", () => {
  const items: PracticeItem[] = PROBLEM_ITEMS.map((it) => ({ ...it }));
  items[3] = { ...items[3], url: "https://leetcode.com/problems/group-anagrams/", solutionUrl: "https://neetcode.io/solutions/group-anagrams" };
  items[2] = { ...items[2], number: null, title: "Two Sum, no number" };
  const bank: Material = {
    ...AIE_MATERIALS.find((m) => m.id === "evals")!,
    id: "nc",
    title: "NeetCode 150",
    practice: { ...LISTED_PROBLEMS, list: { ...LISTED_PROBLEMS.list!, items } },
  };
  const byId = new Map([...AIE_MATERIALS, bank].map((m) => [m.id, m]));
  const row = (itemFrom: number | null, over = {}) => ({ format: "problem-set" as const, id: "nc", task: "NeetCode 150 · problem", done: "solved without hints", minutes: 25, generated: false, itemFrom, itemTo: itemFrom, ...over });

  it("reads the item the row's position names from the source's list", () => {
    const [listed, plain, outOfList] = practiceRowsFor([row(4), row(null), row(99)], byId);
    expect(listed.item?.title).toBe("Group Anagrams");
    expect(plain.item).toBeNull();
    expect(outOfList.item).toBeNull();
  });
  it("labels an item with its number, or its title alone without one", () => {
    expect(itemLabel(items[3])).toBe("49. Group Anagrams");
    expect(itemLabel(items[2])).toBe("Two Sum, no number");
  });
  it("shows the item as number and title, linked, with a solution link and its group as a label", () => {
    const html = renderToStaticMarkup(createElement(DoRows, { rows: practiceRowsFor([row(4)], byId) }));
    expect(html).toContain('<a href="https://leetcode.com/problems/group-anagrams/" target="_blank" rel="noopener noreferrer"');
    expect(html.replace(/<!-- -->/g, "")).toMatch(/>49\. Group Anagrams<\/a>/);
    expect(html).toMatch(/<a href="https:\/\/neetcode.io\/solutions\/group-anagrams" target="_blank" rel="noopener noreferrer"[^>]*>solution<\/a>/);
    expect(html).toContain("Arrays &amp; Hashing");
    expect(html).toContain("solved without hints");
  });
  it("shows the title alone when the item has no number, and no link when it has no url", () => {
    const html = renderToStaticMarkup(createElement(DoRows, { rows: practiceRowsFor([row(3)], byId) }));
    expect(html).toContain("Two Sum, no number");
    expect(html).not.toContain("<a href=\"https://leetcode");
    expect(html).not.toContain("solution</a>");
    expect(html).not.toMatch(/\d\. Two Sum/);
  });
  it("leaves other practice rows as they were", () => {
    const html = renderToStaticMarkup(createElement(DoRows, { rows: practiceRowsFor([row(null, { task: "Problems 1-20" })], byId) }));
    expect(html).toContain("Problems 1-20");
    expect(html).not.toContain("solution");
  });
  it("draws no links inside a link, and shows the item on the day page's Do table too", () => {
    const rows = practiceRowsFor([row(4)], byId);
    const inLink = renderToStaticMarkup(createElement(DoRows, { rows, link: false }));
    expect(inLink).toContain("Group Anagrams");
    expect(inLink).not.toContain("leetcode.com");
    const table = renderToStaticMarkup(createElement(ReadTable, { rows: [], practice: rows, budgetMinutes: 60 })).replace(/<!-- -->/g, "");
    expect(table).toMatch(/>49\. Group Anagrams<\/a>/);
    expect(table).toContain(">solution</a>");
  });
});

describe("imported practice rows", () => {
  it("name their source From file instead of Generated", () => {
    const byId = new Map<string, Material>();
    const [imported, plain] = practiceRowsFor(
      [
        { format: "other", id: null, task: "Merge the branches", done: "Done", minutes: 20, generated: true, imported: true },
        { format: "mock", id: null, task: "A mock", done: "Scored", minutes: 45, generated: true },
      ],
      byId,
    );
    expect(imported.imported).toBe(true);
    expect(practiceSourceLabel(imported)).toBe("From file");
    expect(practiceSourceLabel(plain)).toBe("Generated");
  });
  it("keeps imported on a split week's covers", () => {
    const [row] = coverPracticeRows([{ format: "other", id: null, note: null, task: "Merge the branches", minutes: 20, imported: true }], new Map());
    expect(practiceSourceLabel(row)).toBe("From file");
  });
});
