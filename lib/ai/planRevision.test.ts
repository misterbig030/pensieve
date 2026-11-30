import { beforeEach, describe, expect, it, vi } from "vitest";

vi.mock("ai", () => ({ generateObject: vi.fn() }));
import { generateObject } from "ai";
import { aliasMaterials } from "@/lib/materials";
import { layout, makeNode, makeRoot } from "@/lib/planTree";
import { AIE_MATERIALS } from "@/lib/__fixtures__/aiEngineeringPlan";
import { LISTED_PROBLEMS, PROBLEM_ITEMS } from "@/lib/__fixtures__/problemList";
import type { Material, PracticeCover, PracticeRef } from "@/lib/schemas/material";
import type { PlanNode } from "@/lib/planTree";
import type { ModelCall } from "./logged";
import { assignRefs } from "./planPrompt";
import { revisedTreeSchema } from "@/lib/schemas/plan";
import { applyRevision, LockedNodeError, movedProblems, revisePlanTree, spanFor } from "./planRevision";
import { reconcileSpans } from "./planDraft";

const mockedGenerateObject = vi.mocked(generateObject);

function tree() {
  return layout(
    makeRoot([
      makeNode({
        id: "w1",
        level: "week",
        title: "Fundamentals",
        summary: "s1",
        len: 2,
        children: [
          makeNode({ id: "d1", level: "day", title: "Intro", summary: "a", len: 1, status: "completed" }),
          makeNode({ id: "d2", level: "day", title: "Metrics", summary: "b", len: 1, status: "generated" }),
        ],
      }),
      makeNode({ id: "w2", level: "week", title: "GPUs", summary: "s2", len: 7 }),
      makeNode({ id: "w3", level: "week", title: "Serving", summary: "s3", len: 7 }),
    ]),
  );
}

describe("applyRevision", () => {
  it("keeps ids and statuses for echoed refs and mints ids for new units", () => {
    const original = tree();
    const refs = assignRefs(original); // w1=n1 d1=n2 d2=n3 w2=n4 w3=n5
    const result = applyRevision(
      original,
      refs,
      {
        units: [
          { ref: "n1", title: "Fundamentals", summary: "s1", days: 2, children: [{ ref: "n2", title: "Intro", summary: "a", days: 1 }, { ref: "n3", title: "Metrics, revised", summary: "b2", days: 1 }] },
          { ref: "n5", title: "Serving", summary: "s3", days: 7 },
          { ref: "n4", title: "GPUs", summary: "s2", days: 7 },
          { title: "Mock rounds", summary: "s4", days: 7 },
        ],
      },
      0,
      "day",
    );
    expect(result.children!.map((c) => c.id)).toEqual(["w1", "w3", "w2", expect.stringMatching(/^tmp-/)]);
    expect(result.children![0].children![1].title).toBe("Metrics, revised");
    expect(result.children![0].children![1].status).toBe("generated");
    expect(result.children![0].children![0].status).toBe("completed");
    expect(result.len).toBe(23);
    expect(result.children![1].start).toBe(3);
    expect(result.children![3].level).toBe("week");
    expect(result.children![3].children).toBeNull();
  });

  it("restores locked nodes verbatim even if the model edited them", () => {
    const original = tree();
    const refs = assignRefs(original);
    const result = applyRevision(
      original,
      refs,
      {
        units: [
          { ref: "n1", title: "Fundamentals", summary: "s1", days: 2, children: [{ ref: "n2", title: "Intro CHANGED", summary: "x", days: 1 }, { ref: "n3", title: "Metrics", summary: "b", days: 1 }] },
          { ref: "n4", title: "GPUs", summary: "s2", days: 7 },
          { ref: "n5", title: "Serving", summary: "s3", days: 7 },
        ],
      },
      1,
      "day",
    );
    expect(result.children![0].children![0].title).toBe("Intro");
  });

  it("reads the model's flat outline as the nested tree it describes", () => {
    const original = tree();
    const refs = assignRefs(original); // w1=n1 d1=n2 d2=n3 w2=n4 w3=n5
    const flat = revisedTreeSchema.parse({
      units: [
        { depth: 1, ref: "n1", title: "Fundamentals", summary: "s1", days: 2 },
        { depth: 2, ref: "n2", title: "Intro", summary: "a", days: 1 },
        { depth: 2, ref: "n3", title: "Metrics", summary: "b", days: 1 },
        { depth: 1, ref: "n4", title: "GPUs", summary: "s2", days: 7 },
        { depth: 1, title: "Serving, split", summary: "s3", days: 2 },
        { depth: 2, title: "Batching", summary: "c", days: 1 },
        { depth: 2, title: "Caching", summary: "d", days: 1 },
      ],
    });
    const result = applyRevision(original, refs, flat, 0, "day");
    expect(result.children!.map((w) => [w.level, w.title, w.children?.map((d) => [d.level, d.title]) ?? null])).toEqual([
      ["week", "Fundamentals", [["day", "Intro"], ["day", "Metrics"]]],
      ["week", "GPUs", null],
      ["week", "Serving, split", [["day", "Batching"], ["day", "Caching"]]],
    ]);
    expect(result.children![0].id).toBe("w1");
  });

  it("rejects a revision that drops a locked node", () => {
    const original = tree();
    const refs = assignRefs(original);
    expect(() =>
      applyRevision(
        original,
        refs,
        { units: [{ ref: "n1", title: "Fundamentals", summary: "s1", days: 1, children: [{ ref: "n3", title: "Metrics", summary: "b", days: 1 }] }, { ref: "n4", title: "GPUs", summary: "s2", days: 7 }] },
        1,
        "day",
      ),
    ).toThrow(LockedNodeError);
  });

  it("forces day units to one day and gives week leaves a week's budget on week plans", () => {
    const original = layout(makeRoot([makeNode({ id: "w1", level: "week", title: "A", summary: "a", len: 7, budgetHours: 6 })]));
    const refs = assignRefs(original);
    const result = applyRevision(
      original,
      refs,
      { units: [{ ref: "n1", title: "A", summary: "a", days: 7 }, { title: "B", summary: "b", days: 8 }, { title: "C", summary: "c", days: 3, children: [{ title: "C1", summary: "c1", days: 2 }] }] },
      0,
      "week",
      undefined,
      10,
    );
    expect(result.children![0].budgetHours).toBe(6);
    expect(result.children![1].budgetHours).toBe(10);
    expect(result.children![2].budgetHours).toBeNull();
    expect(result.children![2].children![0].len).toBe(1);
    expect(result.children![2].len).toBe(1);
  });

  it("gives a new week the usual number of days and a kept week its own, whatever the model wrote", () => {
    const original = layout(makeRoot([makeNode({ id: "w1", level: "week", title: "A", summary: "a", len: 3 }), makeNode({ id: "m1", level: "month", title: "M", summary: "m", len: 20 })]));
    const refs = assignRefs(original);
    const result = applyRevision(
      original,
      refs,
      { units: [{ ref: "n1", title: "A", summary: "a", days: 7 }, { title: "B", summary: "b", days: 7 }] },
      0,
      "day",
      undefined,
      6,
      5,
    );
    expect(result.children!.map((c) => c.len)).toEqual([3, 5]);
    expect(spanFor("month", 23, undefined, 5)).toBe(25);
    // A kept month the model left alone keeps its days, even a month saved before the setting; one it resized takes whole weeks.
    expect(spanFor("month", 20, original.children![1], 5)).toBe(20);
    expect(spanFor("month", 30, makeNode({ id: "old", level: "month", title: "M", summary: "m", len: 30 }), 7)).toBe(30);
    expect(spanFor("month", 10, original.children![1], 5)).toBe(10);
    expect(spanFor("month", 7, original.children![1], 5)).toBe(5);
    expect(spanFor("day", 4, undefined, 5)).toBe(1);
  });
});

describe("reconcileSpans", () => {
  it("keeps spans when the count matches", () => {
    expect(reconcileSpans([7, 7, 8, 8], 4, "week", 7)).toEqual([7, 7, 8, 8]);
  });
  it("gives every week the usual number of days when the model returned a different number of weeks", () => {
    expect(reconcileSpans([5, 5, 5, 5, 5, 5], 5, "week", 5)).toEqual([5, 5, 5, 5, 5]);
    expect(reconcileSpans([5, 5, 5, 5, 5, 5], 7, "week", 5)).toEqual([5, 5, 5, 5, 5, 5, 5]);
  });
  it("shares the asked weeks between a different number of months, in whole weeks", () => {
    // Twelve weeks at five days asked as three months; the model wrote two.
    expect(reconcileSpans([20, 20, 20], 2, "month", 5)).toEqual([30, 30]);
    expect(reconcileSpans([20, 20, 20], 7, "month", 5)).toEqual([5, 5, 10, 10, 10, 10, 10]);
    expect(reconcileSpans([20, 20, 20], 13, "month", 5).every((s) => s === 5)).toBe(true);
  });
  it("honours the count for days", () => {
    expect(reconcileSpans([1, 1, 1, 1, 1, 1, 1], 6, "day", 7)).toEqual([1, 1, 1, 1, 1, 1]);
  });
});

describe("applyRevision with materials", () => {
  const toc = { source: "catalogue" as const, url: "u", printPages: false, end: null, chapters: Array.from({ length: 4 }, (_, i) => ({ n: i + 1, title: `C${i + 1}`, page: null, minutes: null, sections: [] })) };
  const aliases = aliasMaterials([{ id: "uuid-book", toc }, { id: "uuid-talk" }]);
  function withRefs() {
    return layout(
      makeRoot([
        makeNode({ id: "d1", level: "day", title: "Intro", summary: "a", len: 1, materials: [{ id: "uuid-talk", tier: "must", minutes: 20, note: null }] }),
        makeNode({ id: "d2", level: "day", title: "Metrics", summary: "b", len: 1, materials: [{ id: "uuid-book", tier: "must", minutes: 40, note: "ch. 1" }] }),
      ]),
    );
  }

  it("edits an assignment without touching the others", () => {
    const original = withRefs();
    const refs = assignRefs(original);
    const result = applyRevision(
      original,
      refs,
      {
        units: [
          { ref: "n1", title: "Intro", summary: "a", days: 1, materials: [{ id: "M2", tier: "should", minutes: 20 }] },
          { ref: "n2", title: "Metrics", summary: "b", days: 1 },
        ],
      },
      0,
      "day",
      aliases,
    );
    expect(result.children![0].materials).toEqual([{ id: "uuid-talk", tier: "should", minutes: 20, note: null, chapter: null, activity: "read" }]);
    // Left out: the kept node keeps its references.
    expect(result.children![1].materials).toEqual([{ id: "uuid-book", tier: "must", minutes: 40, note: "ch. 1" }]);
  });

  it("keeps a split week's Read table when the model writes its covers back", () => {
    const original = layout(
      makeRoot([
        makeNode({
          id: "w1",
          level: "week",
          title: "Split",
          summary: "s",
          len: 2,
          manualSplit: true,
          covers: [
            { id: "uuid-book", note: null, chapter: 2, tier: "must", minutes: 140 },
            { id: "uuid-talk", note: null, tier: "should", minutes: 20 },
          ],
          children: [makeNode({ id: "d1", level: "day", title: "A", summary: "a", len: 1 }), makeNode({ id: "d2", level: "day", title: "B", summary: "b", len: 1 })],
        }),
        makeNode({ id: "w2", level: "week", title: "Later", summary: "l", len: 5, covers: [{ id: "uuid-book", note: null, chapter: 3 }] }),
      ]),
    );
    const result = applyRevision(
      original,
      assignRefs(original),
      {
        units: [
          // The model sees and writes only ids and notes; it rewrote the talk's note.
          { ref: "n1", title: "Split", summary: "s", days: 2, covers: [{ id: "M1.2" }, { id: "M2", note: "first half" }], children: [{ ref: "n2", title: "A", summary: "a", days: 1 }, { ref: "n3", title: "B, lighter", summary: "b", days: 1 }] },
          { ref: "n4", title: "Later", summary: "l", days: 5, covers: [{ id: "M1.3" }, { id: "M1.4" }] },
        ],
      },
      0,
      "day",
      aliases,
      6,
      5,
    );
    expect(result.children![0].covers!.map((r) => [r.id, r.chapter, r.note, r.tier, r.minutes])).toEqual([
      ["uuid-book", 2, null, "must", 140],
      ["uuid-talk", null, "first half", "should", 20],
    ]);
    // A heading's reservation stays a reservation: no tier for its rows, old or new.
    expect(result.children![1].covers!.every((r) => r.tier === undefined)).toBe(true);
  });

  it("drops unknown ids and keeps covers only on headings", () => {
    const original = withRefs();
    const result = applyRevision(
      original,
      assignRefs(original),
      {
        units: [
          { ref: "n1", title: "Intro", summary: "a", days: 1, materials: [{ id: "M7", tier: "must", minutes: 5 }], covers: [{ id: "M1" }] },
          { ref: "n2", title: "Metrics", summary: "b", days: 1 },
        ],
      },
      0,
      "day",
      aliases,
    );
    expect(result.children![0].materials).toBeUndefined();
    expect(result.children![0].covers).toBeUndefined();
  });

  it("resolves chapter ids on revised units", () => {
    const original = withRefs();
    const result = applyRevision(
      original,
      assignRefs(original),
      {
        units: [
          { ref: "n1", title: "Intro", summary: "a", days: 1, materials: [{ id: "M1.2", tier: "must", minutes: 40 }] },
          { ref: "n2", title: "Metrics", summary: "b", days: 1 },
        ],
      },
      0,
      "day",
      aliases,
    );
    expect(result.children![0].materials).toEqual([{ id: "uuid-book", tier: "must", minutes: 40, note: null, chapter: 2, activity: "read" }]);
  });
});

describe("applyRevision with practice", () => {
  const source = (format: "problem-set" | "lab") => ({ format, items: 150, perItemMinutes: 10, minutes: null, answers: true });
  // M1 is reading, M2 a problem list, M3 a lab.
  const aliases = aliasMaterials([{ id: "book" }, { id: "neet", practice: source("problem-set") }, { id: "git-lab", practice: source("lab") }]);
  const split = {
    readingShare: 50,
    practice: "problems and recall",
    reason: "",
    formats: [
      { format: "problem-set" as const, share: 60, focus: "arrays", reason: "" },
      { format: "recall" as const, share: 40, focus: "key terms", reason: "" },
    ],
  };
  const row = { format: "problem-set" as const, id: "neet", task: "Arrays 1-6", done: "All six solved", minutes: 40, generated: false };
  function withPractice() {
    return layout(
      makeRoot([
        makeNode({ id: "d1", level: "day", title: "A", summary: "a", len: 1, materials: [{ id: "book", tier: "must", minutes: 30, note: null }], practice: [row] }),
        makeNode({ id: "d2", level: "day", title: "B", summary: "b", len: 1 }),
      ]),
    );
  }
  const revise = (original: ReturnType<typeof withPractice>, units: Parameters<typeof applyRevision>[2]["units"]) =>
    applyRevision(original, assignRefs(original), { units }, 0, "day", aliases, undefined, 7, split);

  it("keeps an imported sourceless row the model writes back, though its format is not a pick", () => {
    const imported = { format: "problem-set" as const, id: null, task: "LeetCode 703", done: "Solved", minutes: 30, generated: true, imported: true };
    const original = layout(makeRoot([makeNode({ id: "d1", level: "day", title: "A", summary: "a", len: 1, practice: [imported] }), makeNode({ id: "d2", level: "day", title: "B", summary: "b", len: 1 })]));
    const onlyRecall = { ...split, formats: [split.formats[1]] };
    const result = applyRevision(
      original,
      assignRefs(original),
      {
        units: [
          { ref: "n1", title: "A", summary: "a", days: 1, practice: [{ format: "Problem-Set", task: " LeetCode 703 ", done: "Solved", minutes: 30 }, { format: "problem-set", task: "A new one", done: "x", minutes: 20 }] },
          { ref: "n2", title: "B", summary: "b", days: 1 },
        ],
      },
      0,
      "day",
      aliases,
      undefined,
      7,
      onlyRecall,
    );
    // The kept row returns marked imported; a row the model adds is judged as usual and refused.
    expect(result.children![0].practice).toEqual([imported]);
  });

  it("keeps a leaf's practice when the model leaves it out", () => {
    const result = revise(withPractice(), [
      { ref: "n1", title: "A, renamed", summary: "a", days: 1 },
      { ref: "n2", title: "B", summary: "b", days: 1 },
    ]);
    expect(result.children![0].practice).toEqual([row]);
  });

  it("takes a rewritten practice list through the resolver: a generated recall row from the unit's reading, a refused row dropped", () => {
    const result = revise(withPractice(), [
      {
        ref: "n1",
        title: "A",
        summary: "a",
        days: 1,
        materials: [{ id: "M1", tier: "must", minutes: 30 }],
        practice: [
          { format: "problem-set", id: "M2", task: "Arrays 7-12", done: "Solved", minutes: 30 },
          { format: "recall", id: "M1", task: "Six questions on the chapter", done: "Answered from memory", minutes: 10 },
          { format: "lab", id: "M3", task: "Not a pick", done: "x", minutes: 20 },
          { format: "problem-set", id: "M9", task: "Unknown source", done: "x", minutes: 20 },
        ],
      },
      { ref: "n2", title: "B", summary: "b", days: 1 },
    ]);
    expect(result.children![0].practice).toEqual([
      { format: "problem-set", id: "neet", task: "Arrays 7-12", done: "Solved", minutes: 30, generated: false },
      { format: "recall", id: "book", task: "Six questions on the chapter", done: "Answered from memory", minutes: 10, generated: true },
    ]);
  });

  it("keeps a heading's practice reservations when the model leaves them out, and puts practice only on leaves", () => {
    const original = layout(
      makeRoot([
        makeNode({ id: "w1", level: "week", title: "W", summary: "w", len: 7, practiceCovers: [{ format: "problem-set", id: "neet", note: "Arrays" }] }),
      ]),
    );
    const result = revise(original, [
      { ref: "n1", title: "W", summary: "w", days: 7 },
    ]);
    expect(result.children![0].practiceCovers).toEqual([{ format: "problem-set", id: "neet", note: "Arrays" }]);
    const rewritten = revise(original, [
      { ref: "n1", title: "W", summary: "w", days: 7, practiceCovers: [{ format: "problem-set", id: "M2", note: "Trees" }, { format: "lab", id: "M3" }], practice: [{ format: "problem-set", id: "M2", task: "t", done: "d", minutes: 5 }] },
    ]);
    // The lab is no pick, so its reservation is dropped; a heading takes no practice rows.
    expect(rewritten.children![0].practiceCovers).toEqual([{ format: "problem-set", id: "neet", note: "Trees" }]);
    expect(rewritten.children![0].practice).toBeUndefined();
  });

  it("keeps a split week's reservation task and minutes when the model writes them back with ids only", () => {
    const original = layout(
      makeRoot([
        makeNode({
          id: "w1",
          level: "week",
          title: "Split",
          summary: "s",
          len: 2,
          manualSplit: true,
          practiceCovers: [
            { format: "problem-set", id: "neet", note: null, task: "Arrays 1-6", minutes: 40 },
          ],
          children: [makeNode({ id: "d1", level: "day", title: "A", summary: "a", len: 1 }), makeNode({ id: "d2", level: "day", title: "B", summary: "b", len: 1 })],
        }),
      ]),
    );
    const result = revise(original, [
      {
        ref: "n1",
        title: "Split",
        summary: "s",
        days: 2,
        practiceCovers: [{ format: "problem-set", id: "M2", note: "Arrays, harder" }],
        children: [{ ref: "n2", title: "A", summary: "a", days: 1 }, { ref: "n3", title: "B", summary: "b", days: 1 }],
      },
    ]);
    expect(result.children![0].practiceCovers).toEqual([{ format: "problem-set", id: "neet", note: "Arrays, harder", task: "Arrays 1-6", minutes: 40 }]);
  });

  it("keeps a split week's generated reservations when the model rewrites the list, which it cannot name them in", () => {
    const generated = { format: "problem-set" as const, id: null, note: null, task: "Six warm-up questions", minutes: 15 };
    const original = layout(
      makeRoot([
        makeNode({
          id: "w1",
          level: "week",
          title: "Split",
          summary: "s",
          len: 2,
          manualSplit: true,
          practiceCovers: [{ format: "problem-set", id: "neet", note: null, task: "Arrays 1-6", minutes: 40 }, generated],
          children: [makeNode({ id: "d1", level: "day", title: "A", summary: "a", len: 1 }), makeNode({ id: "d2", level: "day", title: "B", summary: "b", len: 1 })],
        }),
      ]),
    );
    const result = revise(original, [
      {
        ref: "n1",
        title: "Split, renamed",
        summary: "s",
        days: 2,
        practiceCovers: [{ format: "problem-set", id: "M2" }],
        children: [{ ref: "n2", title: "A", summary: "a", days: 1 }, { ref: "n3", title: "B", summary: "b", days: 1 }],
      },
    ]);
    expect(result.children![0].practiceCovers).toEqual([{ format: "problem-set", id: "neet", note: null, task: "Arrays 1-6", minutes: 40 }, generated]);
  });

  it("keeps a split week's generated recall reservation, which cites its reading, when the model writes it back by id", () => {
    const recall = { format: "recall" as const, id: "book", note: null, task: "Six questions on hashing", minutes: 15 };
    const original = layout(
      makeRoot([
        makeNode({
          id: "w1",
          level: "week",
          title: "Split",
          summary: "s",
          len: 2,
          manualSplit: true,
          practiceCovers: [{ format: "problem-set", id: "neet", note: null, task: "Arrays 1-6", minutes: 40 }, recall],
          children: [makeNode({ id: "d1", level: "day", title: "A", summary: "a", len: 1 }), makeNode({ id: "d2", level: "day", title: "B", summary: "b", len: 1 })],
        }),
      ]),
    );
    // The prompt asks the model to keep each row's format and source id, so it writes the recall row back as M1.
    const result = revise(original, [
      {
        ref: "n1",
        title: "Split",
        summary: "s",
        days: 2,
        practiceCovers: [{ format: "problem-set", id: "M2" }, { format: "recall", id: "M1" }],
        children: [{ ref: "n2", title: "A", summary: "a", days: 1 }, { ref: "n3", title: "B", summary: "b", days: 1 }],
      },
    ]);
    expect(result.children![0].practiceCovers).toEqual([{ format: "problem-set", id: "neet", note: null, task: "Arrays 1-6", minutes: 40 }, recall]);
  });
});

describe("revisions see and edit unit time", () => {
  beforeEach(() => {
    mockedGenerateObject.mockReset();
  });
  const split = { readingShare: 50, practice: "problems", reason: "", formats: [{ format: "problem-set" as const, share: 100, focus: "arrays", reason: "" }] };
  const cover = (chapter: number) => ({ id: "aie", chapter, note: null });
  /** Three week headings of a day plan, each reserving one chapter of the book, with their own time when `timed`. */
  const weeks = (timed: boolean) =>
    layout(
      makeRoot([
        makeNode({ id: "w1", level: "week", title: "W1", summary: "s", len: 5, covers: [cover(1)], ...(timed ? { time: { reading: 150, practice: { "problem-set": 180 } } } : {}) }),
        makeNode({ id: "w2", level: "week", title: "W2", summary: "s", len: 5, covers: [cover(2)], ...(timed ? { time: { reading: 120, practice: { "problem-set": 200 } } } : {}) }),
        makeNode({ id: "w3", level: "week", title: "W3", summary: "s", len: 5, covers: [cover(3)], ...(timed ? { time: { reading: 60, practice: { "problem-set": 240 } } } : {}) }),
      ]),
    );
  const echo = (ref: string, title: string, extra: Record<string, unknown> = {}) => ({ ref, title, summary: "s", days: 5, ...extra });
  const respond = (object: unknown) =>
    mockedGenerateObject.mockResolvedValueOnce({ object, usage: { inputTokens: 10, outputTokens: 5, inputTokenDetails: {}, outputTokenDetails: {}, totalTokens: 15 }, finishReason: "stop" } as unknown as Awaited<ReturnType<typeof generateObject>>);
  const revise = (tree: PlanNode) => revisePlanTree({ topic: "t", materials: AIE_MATERIALS, granularity: "day", hoursPerWeek: 6, daysPerWeek: 5, split, tree, lockBefore: 0, changeRequest: "x" });

  it("changes only the time the model wrote: a kept unit it left alone keeps its own, a new one without time has none", () => {
    const original = weeks(true);
    const result = applyRevision(
      original,
      assignRefs(original),
      {
        units: [
          echo("n1", "W1"),
          echo("n2", "W2"),
          echo("n3", "W3", { time: { reading: 180, practice: [{ format: "problem-set", minutes: 180 }, { format: "mock", minutes: 60 }] } }),
          { title: "W4", summary: "s", days: 5 },
        ],
      },
      0,
      "day",
      aliasMaterials(AIE_MATERIALS),
      6,
      5,
      split,
    );
    expect(result.children!.map((w) => w.time)).toEqual([
      { reading: 150, practice: { "problem-set": 180 } },
      { reading: 120, practice: { "problem-set": 200 } },
      // Mock is not one of the plan's picks: its minutes are left out, as when drafting.
      { reading: 180, practice: { "problem-set": 180 } },
      undefined,
    ]);
  });

  it("puts time on headings only", () => {
    const original = weeks(true);
    const result = applyRevision(
      original,
      assignRefs(original),
      { units: [echo("n1", "W1", { children: [{ title: "D1", summary: "s", days: 1, time: { reading: 30, practice: [] } }] }), echo("n2", "W2"), echo("n3", "W3")] },
      0,
      "day",
      aliasMaterials(AIE_MATERIALS),
      6,
      5,
      split,
    );
    expect(result.children![0].children![0].time).toBeUndefined();
    expect(result.children![0].time).toEqual({ reading: 150, practice: { "problem-set": 180 } });
  });

  it("tells the learner about units placed one level up because their depth skipped a level", async () => {
    respond({ units: [echo("n1", "W1"), echo("n2", "W2"), echo("n3", "W3")], moved: ["Day 1"] });
    const result = await revise(weeks(true));
    expect(result.problems).toContain('"Day 1" came back without the unit it belongs in, so it was placed one level up. Check where it sits.');
    expect(movedProblems(["A", "B", "C"])).toEqual(['"A", "B" and "C" came back without the unit they belong in, so they were placed one level up. Check where they sit.']);
    expect(movedProblems([])).toEqual([]);
  });

  it("keeps both rows when Week 2 now reads a chapter Week 1 reads, and reports the overlap", async () => {
    respond({ units: [echo("n1", "W1", { covers: [{ id: "M1.1" }] }), echo("n2", "W2", { covers: [{ id: "M1.1" }, { id: "M1.2" }] }), echo("n3", "W3")] });
    const { tree, problems } = await revise(weeks(true));
    expect(tree.children!.map((w) => w.covers?.map((c) => c.chapter))).toEqual([[1], [1, 2], [3]]);
    expect(problems).toEqual(expect.arrayContaining([expect.stringMatching(/^Week 2 reserves AI Engineering.* ch\. 1, which Week 1 holds\.$/)]));
    // The problems stay with the tree, as a draft's do, so confirming the plan saves them.
    expect(tree.problems).toEqual(problems);
  });

  it("leaves the tree without problems when the checks find none", async () => {
    const one = layout(makeRoot([makeNode({ id: "d1", level: "day", title: "A", summary: "a", len: 1, materials: [{ id: "agents", tier: "must", minutes: 12, note: null }] })]));
    one.problems = ["Stale."];
    respond({ units: [{ ref: "n1", title: "A, renamed", summary: "a", days: 1 }] });
    const { tree, problems } = await revisePlanTree({ topic: "t", materials: AIE_MATERIALS.filter((m) => m.id === "agents"), granularity: "day", hoursPerWeek: 6, daysPerWeek: 7, tree: one, lockBefore: 0, changeRequest: "x" });
    expect(problems).toEqual([]);
    expect(tree).not.toHaveProperty("problems");
  });

  it("states the minutes it dropped for a format the plan did not pick", async () => {
    const neet = { ...AIE_MATERIALS[1], id: "neet", title: "NeetCode 150", minutes: null, practice: LISTED_PROBLEMS };
    respond({ units: [echo("n1", "W1"), echo("n2", "W2"), echo("n3", "W3", { time: { reading: 60, practice: [{ format: "problem-set", minutes: 200 }, { format: "mock", minutes: 40 }] } })] });
    const calls: ModelCall[] = [];
    const { tree } = await revisePlanTree({ topic: "t", materials: [...AIE_MATERIALS, neet], granularity: "day", hoursPerWeek: 6, daysPerWeek: 5, split, tree: weeks(true), lockBefore: 0, changeRequest: "x", log: { onCall: (c) => void calls.push(c) } });
    expect(tree.children![2].time).toEqual({ reading: 60, practice: { "problem-set": 200 } });
    expect(calls[0].facts).toContain("dropped time for unpicked mock");
  });

  it("drops time for a pick no source serves when the plan has no materials, as a draft does", async () => {
    respond({ units: [echo("n1", "W1"), echo("n2", "W2"), echo("n3", "W3", { time: { reading: 60, practice: [{ format: "problem-set", minutes: 200 }] } })] });
    const calls: ModelCall[] = [];
    const { tree } = await revisePlanTree({ topic: "t", materials: [], granularity: "day", hoursPerWeek: 6, daysPerWeek: 5, split, tree: weeks(true), lockBefore: 0, changeRequest: "x", log: { onCall: (c) => void calls.push(c) } });
    expect(tree.children![2].time).toEqual({ reading: 60, practice: {} });
    expect(calls[0].facts).toContain("dropped time for unpicked problem-set");
  });

  it("keeps a month not yet planned in weeks as a heading on a week plan: its time and reservations survive an echo", async () => {
    const monthTime = { reading: 300, practice: { "problem-set": 400 } };
    const original = layout(
      makeRoot([
        makeNode({
          id: "m1",
          level: "month",
          title: "M1",
          summary: "s",
          len: 10,
          covers: [cover(1)],
          time: { reading: 200, practice: { "problem-set": 300 } },
          children: [makeNode({ id: "w1", level: "week", title: "W1", summary: "s", len: 5 }), makeNode({ id: "w2", level: "week", title: "W2", summary: "s", len: 5 })],
        }),
        makeNode({ id: "m2", level: "month", title: "M2", summary: "s", len: 10, covers: [cover(2)], time: monthTime }),
      ]),
    );
    const echoed = {
      units: [
        { ref: "n1", title: "M1", summary: "s", days: 10, children: [{ ref: "n2", title: "W1", summary: "s", days: 5 }, { ref: "n3", title: "W2", summary: "s", days: 5 }] },
        { ref: "n4", title: "M2", summary: "s", days: 10 },
      ],
    };
    const applied = applyRevision(original, assignRefs(original), echoed, 0, "week", aliasMaterials(AIE_MATERIALS), 6, 5, split);
    const month2 = applied.children![1];
    expect(month2.time).toEqual(monthTime);
    expect(month2.covers?.map((c) => c.chapter)).toEqual([2]);
    expect(month2.budgetHours).toBeNull();
    respond(echoed);
    const { tree, problems } = await revisePlanTree({ topic: "t", materials: AIE_MATERIALS, granularity: "week", hoursPerWeek: 6, daysPerWeek: 5, split, tree: original, lockBefore: 0, changeRequest: "x" });
    expect(tree.children![1].time).toEqual(monthTime);
    expect(problems.filter((p) => p.includes("no time set"))).toEqual([]);
  });

  it("reports a heading without time only when the revision added or reshaped it", async () => {
    // A plan saved before unit time: Week 2 gains a chapter, Week 4 is new, Weeks 1 and 3 come back as they were.
    respond({ units: [echo("n1", "W1", { covers: [{ id: "M1.1" }] }), echo("n2", "W2", { covers: [{ id: "M1.2" }, { id: "M1.4" }] }), echo("n3", "W3"), { title: "W4", summary: "s", days: 5 }] });
    const { problems } = await revise(weeks(false));
    expect(problems.filter((p) => p.includes("no time set"))).toEqual(["Week 2 has no time set for its activities.", "Week 4 has no time set for its activities."]);
  });
});

describe("revisePlanTree checks the whole tree", () => {
  beforeEach(() => {
    mockedGenerateObject.mockReset();
  });

  it("keeps a plan saved before chapters: whole-book rows with chapter notes survive a rename", async () => {
    const legacy = layout(
      makeRoot([
        makeNode({ id: "d1", level: "day", title: "A", summary: "a", len: 1, materials: [{ id: "aie", tier: "must", minutes: 40, note: "Ch. 1 Introduction" }] }),
        makeNode({ id: "d2", level: "day", title: "B", summary: "b", len: 1, materials: [{ id: "aie", tier: "must", minutes: 40, note: "Ch. 2 Understanding Foundation Models" }] }),
      ]),
    );
    mockedGenerateObject.mockResolvedValueOnce({
      object: {
        units: [
          { ref: "n1", title: "A", summary: "a", days: 1, materials: [{ id: "M1", tier: "must", minutes: 40, note: "Ch. 1 Introduction" }] },
          { ref: "n2", title: "B, renamed", summary: "b", days: 1, materials: [{ id: "M1", tier: "must", minutes: 40, note: "Ch. 2 Understanding Foundation Models" }] },
        ],
      },
      usage: { inputTokens: 10, outputTokens: 5, inputTokenDetails: {}, outputTokenDetails: {}, totalTokens: 15 },
      finishReason: "stop",
    } as unknown as Awaited<ReturnType<typeof generateObject>>);
    const calls: ModelCall[] = [];
    const { tree } = await revisePlanTree({ topic: "t", materials: AIE_MATERIALS, granularity: "day", hoursPerWeek: 6, daysPerWeek: 7, tree: legacy, lockBefore: 0, changeRequest: "rename day 2", log: { onCall: (c) => void calls.push(c) } });
    expect(calls[0].facts.filter((f) => f.startsWith("dropped"))).toEqual([]);
    expect(tree.children!.map((d) => d.materials?.length)).toEqual([1, 1]);
    // The revision runs on the outline model at the outline's effort.
    expect(mockedGenerateObject.mock.calls[0][0]).toEqual(expect.objectContaining({ providerOptions: { anthropic: { effort: "high" } } }));
  });

  it("keeps a duplicated resource and a bare book id after one call, and reports them", async () => {
    const two = layout(
      makeRoot([
        makeNode({ id: "d1", level: "day", title: "A", summary: "a", len: 1, materials: [{ id: "aie", tier: "must", minutes: 107, note: null, chapter: 1 }] }),
        makeNode({ id: "d2", level: "day", title: "B", summary: "b", len: 1 }),
      ]),
    );
    mockedGenerateObject.mockResolvedValueOnce({
      object: {
        units: [
          { ref: "n1", title: "A", summary: "a", days: 1, materials: [{ id: "M1.1", tier: "must", minutes: 107 }, { id: "M2", tier: "should", minutes: 12 }] },
          { ref: "n2", title: "B", summary: "b", days: 1, materials: [{ id: "M2", tier: "should", minutes: 12 }, { id: "M1", tier: "should", minutes: 10 }, { id: "M3", tier: "should", minutes: 79 }] },
        ],
      },
      usage: { inputTokens: 10, outputTokens: 5, inputTokenDetails: {}, outputTokenDetails: {}, totalTokens: 15 },
      finishReason: "stop",
    } as unknown as Awaited<ReturnType<typeof generateObject>>);
    const calls: ModelCall[] = [];
    const { tree, problems } = await revisePlanTree({ topic: "t", materials: AIE_MATERIALS, granularity: "day", hoursPerWeek: 6, daysPerWeek: 7, tree: two, lockBefore: 0, changeRequest: "x", log: { onCall: (c) => void calls.push(c) } });
    expect(calls).toHaveLength(1);
    expect(calls[0].facts).toEqual(expect.arrayContaining(["breach: Day 2 reads M2, which Day 1 holds", "breach: Day 2 refers to M1 as a whole; use its chapters"]));
    expect(calls[0].facts.filter((f) => f.startsWith("dropped"))).toEqual([]);
    expect(tree.children![1].materials!.map((r) => r.id)).toEqual(["agents", "aie", "evals"]);
    expect(problems).toEqual(
      expect.arrayContaining([expect.stringMatching(/^Day 2 reads Building Effective AI Agents, which Day 1 holds\.$/), expect.stringMatching(/^Day 2 refers to AI Engineering.* as a whole rather than by its chapters\.$/)]),
    );
  });

  it("states a locked unit's breaches as admin facts, not as the learner's problems", async () => {
    const agents = { id: "agents", tier: "must" as const, minutes: 12, note: null };
    const evals = { id: "evals", tier: "must" as const, minutes: 12, note: null };
    const saved = layout(
      makeRoot([
        makeNode({
          id: "w1",
          level: "week",
          title: "Done",
          summary: "s",
          len: 2,
          children: [
            makeNode({ id: "d1", level: "day", title: "A", summary: "a", len: 1, status: "completed", materials: [agents] }),
            makeNode({ id: "d2", level: "day", title: "B", summary: "b", len: 1, status: "completed", materials: [agents] }),
          ],
        }),
        makeNode({
          id: "w2",
          level: "week",
          title: "Open",
          summary: "s",
          len: 2,
          children: [makeNode({ id: "d3", level: "day", title: "C", summary: "c", len: 1, materials: [evals] }), makeNode({ id: "d4", level: "day", title: "D", summary: "d", len: 1 })],
        }),
      ]),
    );
    mockedGenerateObject.mockResolvedValueOnce({
      object: {
        units: [
          { ref: "n1", title: "Done", summary: "s", days: 2, children: [{ ref: "n2", title: "A", summary: "a", days: 1 }, { ref: "n3", title: "B", summary: "b", days: 1 }] },
          {
            ref: "n4",
            title: "Open",
            summary: "s",
            days: 2,
            children: [
              { ref: "n5", title: "C", summary: "c", days: 1 },
              { ref: "n6", title: "D", summary: "d", days: 1, materials: [{ id: "M3", tier: "must", minutes: 12 }] },
            ],
          },
        ],
      },
      usage: { inputTokens: 10, outputTokens: 5, inputTokenDetails: {}, outputTokenDetails: {}, totalTokens: 15 },
      finishReason: "stop",
    } as unknown as Awaited<ReturnType<typeof generateObject>>);
    const calls: ModelCall[] = [];
    const { tree, problems } = await revisePlanTree({ topic: "t", materials: AIE_MATERIALS, granularity: "day", hoursPerWeek: 6, daysPerWeek: 7, tree: saved, lockBefore: 2, changeRequest: "x", log: { onCall: (c) => void calls.push(c) } });
    // Week 1 is done: the learner can't change it, so its duplicate read is the admin's to see.
    expect(problems.filter((p) => p.startsWith("Week 1"))).toEqual([]);
    expect(calls[0].facts.filter((f) => f.startsWith("locked unit: Week 1 · Day 2"))).toHaveLength(1);
    // Week 2 is open: its duplicate read is the learner's.
    expect(problems.filter((p) => p.startsWith("Week 2 · Day 2 reads"))).toHaveLength(1);
    expect(tree.problems).toEqual(problems);
  });

  it("puts ids the model copied into a unit's text in words, with a fact", async () => {
    const one = layout(makeRoot([makeNode({ id: "d1", level: "day", title: "A", summary: "a", len: 1, materials: [{ id: "aie", tier: "must", minutes: 107, note: null, chapter: 1 }] })]));
    mockedGenerateObject.mockResolvedValueOnce({
      object: { units: [{ ref: "n1", title: "A", summary: "Read M1.1 again.", days: 1, materials: [{ id: "M1.1", tier: "must", minutes: 107, note: "all of M1.1" }] }] },
      usage: { inputTokens: 10, outputTokens: 5, inputTokenDetails: {}, outputTokenDetails: {}, totalTokens: 15 },
      finishReason: "stop",
    } as unknown as Awaited<ReturnType<typeof generateObject>>);
    const calls: ModelCall[] = [];
    const { tree } = await revisePlanTree({ topic: "t", materials: AIE_MATERIALS, granularity: "day", hoursPerWeek: 6, daysPerWeek: 7, tree: one, lockBefore: 0, changeRequest: "x", log: { onCall: (c) => void calls.push(c) } });
    expect(tree.children![0].summary).toBe("Read AI Engineering ch. 1 again.");
    expect(tree.children![0].materials![0].note).toBe("all of ch. 1");
    expect(calls[0].facts).toContain("ids put in words in 2 fields");
  });
});

describe("applyRevision with an item list", () => {
  const aliases = aliasMaterials([{ id: "book" }, { id: "neet", practice: LISTED_PROBLEMS }]);
  const split = { readingShare: 50, practice: "problems", reason: "", formats: [{ format: "problem-set" as const, share: 100, focus: "arrays", reason: "" }] };
  // Saved before item lists: a row naming the source without an item. And one item row.
  const old = { format: "problem-set" as const, id: "neet", task: "Arrays 1-3", done: "Solved", minutes: 45, generated: false };
  const anagram = { format: "problem-set" as const, id: "neet", task: "Group Anagrams", done: "Solved", minutes: 25, generated: false, itemFrom: 4, itemTo: 4 };

  it("keeps a saved row without an item when the model writes it back, and an item row by its alias", () => {
    const original = layout(makeRoot([makeNode({ id: "d1", level: "day", title: "A", summary: "a", len: 1, practice: [old, anagram] })]));
    const result = applyRevision(
      original,
      assignRefs(original),
      {
        units: [
          {
            ref: "n1",
            title: "A, renamed",
            summary: "a",
            days: 1,
            practice: [
              { format: "problem-set", id: "M2", task: "Arrays 1-3", done: "Solved", minutes: 45 },
              { format: "problem-set", id: "M2.4", task: "Group Anagrams", done: "Solved", minutes: 25 },
            ],
          },
        ],
      },
      0,
      "day",
      aliases,
      undefined,
      7,
      split,
    );
    expect(result.children![0].practice).toEqual([old, anagram]);
  });
});

describe("revisePlanTree reports rows it adds or changes by the drafting rules, and states saved ones as facts", () => {
  beforeEach(() => {
    mockedGenerateObject.mockReset();
  });
  const material = (id: string, extra: Partial<Material>): Material => ({ id, origin: "research", type: "link", kind: "course", url: `https://example.com/${id}`, title: id, author: null, year: null, why: null, backbone: false, verifiedAt: null, fetchedTitle: null, recommendedBy: [], sig: null, ...extra });
  // M1 reading, M2 the 21-problem list (P), M3 a problem list without items (Q).
  const materials = [material("book", { kind: "book" }), material("P", { practice: LISTED_PROBLEMS }), material("Q", { practice: { format: "problem-set", items: 40, perItemMinutes: 10, minutes: null, answers: true } })];
  const split = { readingShare: 50, practice: "problems", reason: "", formats: [{ format: "problem-set" as const, share: 100, focus: "arrays", reason: "" }] };
  const item = (n: number, task = PROBLEM_ITEMS[n - 1].title): PracticeRef => ({ format: "problem-set", id: "P", task, done: "solved", minutes: 15, generated: false, itemFrom: n, itemTo: n });
  const old: PracticeRef = { format: "problem-set", id: "P", task: "Arrays 1-3", done: "solved", minutes: 45, generated: false };
  const run = (from: number, to: number): PracticeCover => ({ format: "problem-set", id: "P", note: null, itemFrom: from, itemTo: to });
  const day = (id: string, practice: PracticeRef[] = []) => makeNode({ id, level: "day", title: id, summary: "s", len: 1, practice });
  /**
   * Saved: week 1 reserves items 1–3, its days did item 1, an itemless row and item 3; week 2 reserves 3–6 and the
   * unlisted Q, its first day repeats item 3; week 3 reserves nothing. Refs: w1 n1, d1 n2, d2 n3, w2 n4, e1 n5, e2 n6, w3 n7, f1 n8.
   */
  const saved = () =>
    layout(
      makeRoot([
        makeNode({ id: "w1", level: "week", title: "W1", summary: "s", len: 2, practiceCovers: [run(1, 3)], children: [day("d1", [item(1)]), day("d2", [old, item(3)])] }),
        makeNode({ id: "w2", level: "week", title: "W2", summary: "s", len: 2, practiceCovers: [run(3, 6), { format: "problem-set", id: "Q", note: "Graphs" }], children: [day("e1", [item(3)]), day("e2")] }),
        makeNode({ id: "w3", level: "week", title: "W3", summary: "s", len: 1, children: [day("f1")] }),
      ]),
    );
  type Draft = { format: string; id?: string; task: string; done: string; minutes: number };
  const row = (id: string, task: string): Draft => ({ format: "problem-set", id, task, done: "solved", minutes: 15 });
  /** The model's answer: every unit echoed, with these practice lists on days e1, e2 and f1. */
  const answer = (e1: Draft[], e2: Draft[], f1: Draft[], d2: Draft[] = [row("M2", "Arrays 1-3"), row("M2.3", "Two Sum")], d1?: Draft[]) => ({
    units: [
      { ref: "n1", title: "W1", summary: "s", days: 2, children: [{ ref: "n2", title: "d1", summary: "s", days: 1, ...(d1 ? { practice: d1 } : {}) }, { ref: "n3", title: "d2", summary: "s", days: 1, practice: d2 }] },
      { ref: "n4", title: "W2", summary: "s", days: 2, children: [{ ref: "n5", title: "e1", summary: "s", days: 1, practice: e1 }, { ref: "n6", title: "e2", summary: "s", days: 1, practice: e2 }] },
      { ref: "n7", title: "W3", summary: "s", days: 1, children: [{ ref: "n8", title: "f1", summary: "s", days: 1, practice: f1 }] },
    ],
  });
  const revise = async (object: unknown) => {
    mockedGenerateObject.mockResolvedValueOnce({ object, usage: { inputTokens: 10, outputTokens: 5, inputTokenDetails: {}, outputTokenDetails: {}, totalTokens: 15 }, finishReason: "stop" } as unknown as Awaited<ReturnType<typeof generateObject>>);
    const calls: ModelCall[] = [];
    const { tree, problems } = await revisePlanTree({ topic: "t", materials, granularity: "day", daysPerWeek: 5, split, tree: saved(), lockBefore: 0, changeRequest: "x", log: { onCall: (c) => void calls.push(c) } });
    const days = (tree.children ?? []).flatMap((w) => w.children ?? []);
    const practiceOf = (id: string) => days.find((d: PlanNode) => d.id === id)?.practice;
    return { facts: calls[0].facts, practiceOf, tree, problems };
  };

  it("keeps saved runs as they are: revision sizes no run", async () => {
    // Week 1 written back with the source alone, week 2 with its own run: both keep their saved runs, which are far
    // from an even share of the list's time, and week 2's saved overlap on item 3 stays a fact, untrimmed.
    const object = answer([], [], []);
    object.units[0] = { ...object.units[0], practiceCovers: [{ format: "problem-set", id: "M2" }] } as (typeof object.units)[number];
    object.units[1] = { ...object.units[1], practiceCovers: [{ format: "problem-set", id: "M2", from: 3, to: 6 }, { format: "problem-set", id: "M3", note: "Graphs" }] } as (typeof object.units)[number];
    const { tree, facts } = await revise(object);
    expect(tree.children!.map((w) => w.practiceCovers)).toEqual([[run(1, 3)], [run(3, 6), { format: "problem-set", id: "Q", note: "Graphs" }], undefined]);
    expect(facts.filter((f) => f.startsWith("dropped") || f.startsWith("trimmed"))).toEqual([]);
  });

  it("goes without an itemless row it adds, keeps a repeated item and a source reserved elsewhere with problems, and saved rows with facts", async () => {
    const { facts, practiceOf, problems } = await revise(
      answer([row("M2.3", "Two Sum")], [row("M2", "Queue problems"), row("M2.3", "Two Sum")], [row("M2.7", "Product of Array Except Self"), row("M3", "Graphs 1-3")]),
    );
    // (a) A new itemless row of a listed source is unknown: it never reaches the plan. (b) A new repeat of item 3 stays, reported.
    expect(practiceOf("e2")?.map((r) => r.itemFrom)).toEqual([3]);
    // (c) Week 3 reserved nothing, and both sources are reserved by other weeks: its new rows stay, reported.
    expect(practiceOf("f1")?.map((r) => [r.id, r.itemFrom ?? null])).toEqual([
      ["P", 7],
      ["Q", null],
    ]);
    expect(facts).toEqual(
      expect.arrayContaining([
        'breach: Week 2 · Day 2 assigns Problems M2.3 "Two Sum", which Week 1 · Day 2 already assigns',
        'breach: Week 3 · Day 1 assigns Problems M2.7 "Product of Array Except Self", which Week 3 did not reserve',
      ]),
    );
    expect(facts.filter((f) => f.startsWith("dropped") || f.startsWith("trimmed"))).toEqual([]);
    expect(problems).toHaveLength(3);
    expect(problems).toEqual(expect.arrayContaining([expect.stringMatching(/^Week 2 · Day 2 assigns Problems .*"Two Sum", which Week 1 · Day 2 already assigns\.$/)]));
    // (d) The saved itemless row and the saved repeat stay, stated as facts only.
    // (The model wrote 15 min for the itemless row; minutes do not make a row new.)
    expect(practiceOf("d2")).toEqual([{ ...old, minutes: 15 }, item(3)]);
    expect(practiceOf("e1")).toEqual([item(3)]);
    expect(facts).toEqual(
      expect.arrayContaining(['Week 2 · Day 1 assigns Problems M2.3 "Two Sum", which Week 1 · Day 2 already assigns', 'Week 1 · Day 2 assigns Problems "Arrays 1-3" from M2 without an item']),
    );
    expect(facts.filter((f) => /^breach: (Week 1|Week 2 · Day 1) /.test(f))).toEqual([]);
  });

  it("keeps a saved item row whose task the model reworded, and holds an itemless row it rewrote to the drafting rules", async () => {
    const { facts, practiceOf } = await revise(answer([row("M2.3", "Two Sum, again")], [], []));
    // (e) An item row is its item: reworded, it is still the saved row, so its repeat of item 3 stays a fact.
    expect(practiceOf("e1")).toEqual([item(3, "Two Sum, again")]);
    expect(facts).toContain('Week 2 · Day 1 assigns Problems M2.3 "Two Sum, again", which Week 1 · Day 2 already assigns');
    expect(facts.filter((f) => f.startsWith("dropped"))).toEqual([]);
    // An itemless saved row the model rewrote with another task is new, so it is unknown and goes.
    const edited = await revise(answer([row("M2.3", "Two Sum")], [], [], [row("M2", "Arrays 1-3 and Queue"), row("M2.3", "Two Sum")]));
    expect(edited.practiceOf("d2")).toEqual([item(3)]);
  });

  it("reports a new repeat on an earlier day than the saved row that holds the item, and an extra copy of a saved row", async () => {
    // Day 1 of Week 1 gains item 3, which Day 2 (saved, later in the week) already assigns.
    const earlier = await revise(answer([row("M2.3", "Two Sum")], [], [], undefined, [row("M2.1", "Contains Duplicate"), row("M2.3", "Two Sum")]));
    expect(earlier.practiceOf("d1")?.map((r) => r.itemFrom)).toEqual([1, 3]);
    expect(earlier.practiceOf("d2")).toEqual([{ ...old, minutes: 15 }, item(3)]);
    expect(earlier.facts).toContain('breach: Week 1 · Day 1 assigns Problems M2.3 "Two Sum", which Week 2 · Day 1 already assigns');
    expect(earlier.problems).toHaveLength(1);
    // Day 2 written back with its item 3 twice: the copy past the saved one is new, and is reported.
    const twice = await revise(answer([row("M2.3", "Two Sum")], [], [], [row("M2", "Arrays 1-3"), row("M2.3", "Two Sum"), row("M2.3", "Two Sum")]));
    expect(twice.practiceOf("d2")?.map((r) => r.itemFrom ?? null)).toEqual([null, 3, 3]);
    expect(twice.facts).toContain('breach: Week 1 · Day 2 assigns Problems M2.3 "Two Sum", which Week 2 · Day 1 already assigns');
    expect(twice.problems).toHaveLength(1);
  });
});

describe("a saved list too fine to plan by, in a revision", () => {
  beforeEach(() => {
    mockedGenerateObject.mockReset();
  });
  /** An 11-minute essay saved with its nine headings as units, as research saved such lists before. */
  const essay: Material = {
    ...AIE_MATERIALS[1],
    id: "essay",
    title: "The Essay",
    minutes: 11,
    minutesBasis: "measured",
    toc: { source: "page", url: "https://example.com/essay", printPages: false, end: null, chapters: [2, 2, 1, 1, 1, 1, 1, 1, 1].map((minutes, i) => ({ n: null, title: `Heading ${i + 1}`, page: null, minutes, sections: [] })) },
  };
  const tree = (chapter: number | null) => layout(makeRoot([makeNode({ id: "d1", level: "day", title: "A", summary: "a", len: 1, materials: [{ id: "essay", tier: "must", minutes: 11, note: null, chapter, activity: "read" }] })]));
  const revise = async (chapter: number | null) => {
    mockedGenerateObject.mockResolvedValueOnce({ object: { units: [{ ref: "n1", title: "A", summary: "a", days: 1 }] }, usage: { inputTokens: 10, outputTokens: 5, inputTokenDetails: {}, outputTokenDetails: {}, totalTokens: 15 }, finishReason: "stop" } as unknown as Awaited<ReturnType<typeof generateObject>>);
    await revisePlanTree({ topic: "t", materials: [essay], granularity: "day", hoursPerWeek: 6, daysPerWeek: 7, tree: tree(chapter), lockBefore: 0, changeRequest: "x" });
    return (mockedGenerateObject.mock.calls[0][0] as { prompt: string }).prompt;
  };

  it("lists no units when the plan reads the essay whole", async () => {
    expect(await revise(null)).not.toContain("M1.1");
  });

  it("keeps them when the plan reads one by id", async () => {
    expect(await revise(1)).toContain('M1.1 "Heading 1"');
  });
});
