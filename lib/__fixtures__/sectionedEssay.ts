import { AIE_MATERIALS } from "@/lib/__fixtures__/aiEngineeringPlan";
import type { Material, MaterialRef } from "@/lib/schemas/material";

/** The page headings research read as the essay's units: unnumbered, as a page's headings are. */
const SECTIONS = [
  "Why senior loops differ",
  "Coding rounds",
  "System design rounds",
  "Behavioral rounds",
  "Leadership signals",
  "Take-home work",
  "Levels and offers",
  "A preparation plan",
  "Common mistakes",
];

/**
 * An 11-minute essay that research split into its nine page headings, as on the track "Senior software engineer
 * interview preparation", whose Week 1 · Day 1 read each heading as its own 1-minute row.
 */
export const SECTIONED_ESSAY: Material = {
  ...AIE_MATERIALS.find((m) => m.id === "evals")!,
  id: "senior",
  title: "Senior Software Engineer Interviews in 2026: How To Prepare and What To Expect",
  url: "https://example.com/senior",
  minutes: 11,
  toc: {
    source: "page",
    url: "https://example.com/senior",
    printPages: false,
    end: null,
    chapters: SECTIONS.map((title) => ({ n: null, title, page: null, minutes: 1, sections: [] })),
  },
};

/** That day's reading: the essay's nine headings at a minute each, then a book chapter. */
export const SECTIONED_DAY: MaterialRef[] = [
  ...SECTIONS.map((_, i): MaterialRef => ({ id: "senior", tier: "must", minutes: 1, note: null, chapter: i + 1 })),
  { id: "aie", tier: "must", minutes: 32, note: "The Rise of AI Engineering", chapter: 1 },
];
