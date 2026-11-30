import { readFileSync } from "node:fs";
import { join } from "node:path";
import { gunzipSync } from "node:zlib";
import { describe, expect, it } from "vitest";
import { chapterListSchema, type MaterialPractice, type PracticeList } from "@/lib/schemas/material";
import { extractHtml } from "./extract";
import { checkUnits, citedUnfetched, withoutFineToc, type SeenPage, type StructureAnswer, type StructureRole, type UnitsVerdict } from "./units";

function fixture(name: string): string {
  return gunzipSync(readFileSync(join(__dirname, "__fixtures__", "pages", `${name}.html.gz`))).toString("utf8");
}

/** A page as a finder tool hands it back, read from HTML the way the fetcher reads it. */
function seen(url: string, html: string, finalUrl = url): SeenPage {
  const p = extractHtml(html, finalUrl);
  return { url, finalUrl, title: p.title, words: p.words ?? null, durationMinutes: p.durationMinutes ?? null, pdfPages: null, outline: p.outline ?? null, text: p.text };
}

/** A page with no outline: a video, a PDF, a short folder page. */
function bare(url: string, over: Partial<SeenPage>): SeenPage {
  return { url, finalUrl: url, title: null, words: null, durationMinutes: null, pdfPages: null, outline: null, text: "", ...over };
}

function readme(title: string, body: string): string {
  return `<html><head><title>${title}</title></head><body><article class="markdown-body">${body}</article></body></html>`;
}

const filler = (n: number) => Array(n).fill("lorem").join(" ");
const slug = (t: string) => t.toLowerCase().replace(/[^a-z0-9]+/g, "-").replace(/^-|-$/g, "");
/** h2 sections as GitHub renders them: the anchor carries the `user-content-` prefix; each section is its title plus `words` filler. */
const h2s = (titles: string[], words: number) => titles.map((t) => `<h2 id="user-content-${slug(t)}">${t}</h2><p>${filler(words)}</p>`).join("");

const REPO = "https://github.com/a/b";
const PRIMER = "https://github.com/donnemartin/system-design-primer";
const PRACTICE: MaterialPractice = { format: "design-exercise", items: null, perItemMinutes: null, minutes: null, answers: true };

type Unit = StructureAnswer["units"][number];
const unit = (title: string, at: string, over: Partial<Unit> = {}): Unit => ({ title, at, kind: "read", group: null, minutes: null, ...over });
const answer = (units: Unit[], over: Partial<StructureAnswer> = {}): StructureAnswer => ({ note: "", whole: false, units, listUrl: null, ...over });

function check(opts: {
  answer: StructureAnswer;
  pages: SeenPage[];
  role?: StructureRole;
  material?: Partial<{ url: string; kind: "repo" | "book" | "course"; minutes: number | null; minutesBasis: "measured" | "estimated" | null; practice: MaterialPractice | null }>;
  lists?: PracticeList[];
}) {
  return checkUnits({
    material: { url: REPO, kind: "repo", minutes: null, minutesBasis: null, practice: null, ...opts.material },
    role: opts.role ?? "read",
    answer: opts.answer,
    pages: opts.pages,
    lists: opts.lists ?? [],
  });
}

const primerPage = seen(PRIMER, fixture("github-readme"));
const primerH2 = primerPage.outline!.headings.filter((h) => h.level === 2);
const primerUnits = () => primerH2.map((h) => unit(h.title, `${PRIMER}#${h.anchor}`));

const SECTIONS = Array.from({ length: 22 }, (_, i) => `Section ${i + 1}`);
const sectionsPage = seen(REPO, readme("a/b", h2s(SECTIONS, 100)));
const sectionUnits = () => SECTIONS.map((t) => unit(t, `${REPO}#${slug(t)}`));

/** A course README linking four week folders, and the folders: week 3's link says only "notebook". */
function hubPages(): SeenPage[] {
  const hub = seen(
    REPO,
    readme("a/b", `<h2 id="user-content-weeks">Weeks</h2><ul>
      <li><a href="/a/b/tree/main/week01">Week 1: Intro</a></li>
      <li><a href="/a/b/tree/main/week02">Week 2: Audio features and spectrograms</a></li>
      <li><a href="/a/b/tree/main/week03">notebook</a></li>
      <li><a href="/a/b/tree/main/week04">Week 4: Vocoders</a></li></ul>`),
  );
  const week = (n: number, heading: string) => seen(`${REPO}/tree/main/week0${n}`, readme(`week0${n}`, `<h1>${heading}</h1><p>${filler(100)}</p>`));
  return [hub, week(1, "Intro"), week(2, "Audio"), week(3, "Week 3: Transformers"), week(4, "Vocoders")];
}

const LAB: MaterialPractice = { format: "lab", items: null, perItemMinutes: 5, minutes: null, answers: false };

/**
 * A page with a given outline, without HTML: each heading [level, title, words] gets the anchor its title slugs to, and
 * the page's text is its headings and `text`. For pages the eval logged only as outlines.
 */
function outlined(url: string, title: string, words: number, headings: [number, string, number, (string | null)?][], text = ""): SeenPage {
  const hs = headings.map(([level, t, w, anchor]) => ({ level, title: t, anchor: anchor === undefined ? slug(t) : anchor, words: w, links: [] }));
  return { url, finalUrl: url, title, words, durationMinutes: null, pdfPages: null, outline: { words, headings: hs, links: [] }, text: `${hs.map((h) => h.title).join("\n")}\n${text}` };
}

// aieng-1 (draft-2026-11-05T20-45-12-383Z): two pages whose outlines calls.json logged, cut at 1500 characters. Totals,
// the first headings and every answered heading's title and anchor are as logged; the sizes of the rest are set to give
// the coverage the eval reported (4% and 66%).
const RECIPE = "https://arize.com/blog/ai-evals-maven-course-homework-the-recipe-bot-workflow";
const RECIPE_STEPS: [string, number][] = [
  ["Step 1: Prompt Design and Iteration", 300],
  ["Step 2: Synthetic Data and Error Analysis", 330],
  ["Step 3: Evaluators with LLM-as-a-Judge", 320],
  ["Step 4: Retrieval Evaluation for RAG", 310],
  ["Step 5: State-Level Diagnostics with Evals", 290],
];
const recipePage = () =>
  outlined(RECIPE, "AI Evals Maven Course Homework: Recipe Bot With Phoenix", 1908, [
    [1, "AI Evals Maven Course Homework: the Recipe Bot Workflow", 1905, null],
    [3, "Build better agents with Arize", 40, null],
    ...RECIPE_STEPS.map(([t, w]): [number, string, number] => [2, t, w]),
    [2, "Recap", 80],
  ]);
const RECIPE_ANSWER = answer(
  [...RECIPE_STEPS.map(([t]) => unit(t, `${RECIPE}#${slug(t)}`, { kind: "practice" })), unit("Recap", `${RECIPE}#recap`)],
  { note: "Blog post walking through five homework steps for a Recipe Bot evals course using Phoenix; best as a short overview before the linked GitHub tutorials." },
);

const INTERVIEW = "https://productionaiengineer.com/blog/ai-engineer-interview-questions";
const QUESTION_GROUPS = "The questions, with model answers";
/** The page's ten questions, reconstructed: the log cut the page before them. */
const INTERVIEW_QUESTIONS: [string, string][] = [
  ["LLM fundamentals", "How does a transformer decide what to attend to?"],
  ["LLM fundamentals", "When would you fine-tune instead of prompting?"],
  ["RAG and retrieval", "How do you choose a chunk size for retrieval?"],
  ["RAG and retrieval", "How do you evaluate a retriever on its own?"],
  ["RAG and retrieval", "When does hybrid search beat dense retrieval?"],
  ["Agents and tool use", "How do you stop an agent looping on a failing tool?"],
  ["Agents and tool use", "How do you decide what becomes a tool?"],
  ["Production, LLMOps, and evals", "How do you catch a regression before users do?"],
  ["Production, LLMOps, and evals", "What do you log for every model call?"],
  ["Production, LLMOps, and evals", "How do you keep an LLM judge honest?"],
];
const interviewPage = () =>
  outlined(
    INTERVIEW,
    "AI Engineer Interview Questions (RAG & System Design) — ProductionAIEngineer",
    2644,
    [
      [1, "AI Engineer Interview Questions (RAG & System Design)", 2632, null],
      [2, QUESTION_GROUPS, 1061],
      [3, "LLM fundamentals", 195],
      [3, "RAG and retrieval", 313],
      [3, "Agents and tool use", 201],
      [3, "Production, LLMOps, and evals", 347],
      [2, "The system design round: a worked drill", 362],
      [2, "The take-home project: what reviewers actually check", 260],
      [2, "The behavioral round: narrating a project", 220],
      [2, "How to practice", 300],
      [2, "FAQ", 220],
    ],
    INTERVIEW_QUESTIONS.map(([, q]) => q).join("\n"),
  );
const INTERVIEW_ANSWER = answer(
  [
    ...["LLM fundamentals", "RAG and retrieval", "Agents and tool use", "Production, LLMOps, and evals"].map((t) => unit(t, `${INTERVIEW}#${slug(t)}`, { group: QUESTION_GROUPS })),
    unit("The system design round: a worked drill", `${INTERVIEW}#the-system-design-round-a-worked-drill`, { kind: "practice" }),
    unit("The take-home project: what reviewers actually check", `${INTERVIEW}#the-take-home-project-what-reviewers-actually-check`),
    unit("The behavioral round: narrating a project", `${INTERVIEW}#the-behavioral-round-narrating-a-project`),
    unit("How to practice", `${INTERVIEW}#how-to-practice`, { kind: "practice" }),
    unit("FAQ", `${INTERVIEW}#faq`),
  ],
  { note: "Single essay: ten interview questions with model answers in four topic groups, then system design drill, take-home, behavioral, practice routine and FAQ. Good for interview prep." },
);

describe("checkUnits", () => {
  it("rule 1: a whole answer, or one with no units, keeps the material whole", () => {
    const whole = { toc: null, minutes: null, basis: null, list: null, refused: null, facts: ["whole"] };
    expect(check({ answer: answer(sectionUnits(), { whole: true }), pages: [sectionsPage] })).toEqual(whole);
    expect(check({ answer: answer([]), pages: [sectionsPage] })).toEqual(whole);
  });

  it("rule 2: units of a kind the role does not have are discarded with a fact", () => {
    const units = [...sectionUnits().slice(0, 20), unit("Section 21", `${REPO}#section-21`, { kind: "practice" }), unit("Section 22", `${REPO}#section-22`, { kind: "practice" })];
    const v = check({ answer: answer(units), pages: [sectionsPage], role: "read", material: { practice: PRACTICE } });
    expect(v.refused).toBeNull();
    expect(v.toc!.chapters.map((c) => c.title)).toEqual(SECTIONS.slice(0, 20));
    expect(v.list).toBeNull();
    expect(v.facts).toContain("2 practice units discarded: the source is read only");
  });

  it("rule 2: a practice-role answer's reading units are discarded, and its practice units become a list", () => {
    const designs = primerPage.outline!.headings.filter((h) => h.level === 3 && h.title.startsWith("Design "));
    expect(designs.length).toBeGreaterThanOrEqual(3);
    const units = [...primerUnits(), ...designs.map((h) => unit(h.title, `${PRIMER}#${h.anchor}`, { kind: "practice", group: "System design" }))];
    const v = check({ answer: answer(units), pages: [primerPage], role: "practice", material: { url: PRIMER, practice: PRACTICE } });
    expect(v.refused).toBeNull();
    expect(v.toc).toBeNull();
    expect(v.minutes).toBeNull();
    expect(v.basis).toBeNull();
    expect(v.facts).toContain(`${primerH2.length} reading units discarded: the source is practice only`);
    expect(v.list!.items.length).toBeGreaterThanOrEqual(3);
    expect(v.list!.items.map((i) => i.title)).toEqual(designs.map((h) => h.title));
    expect(v.list!.items[0]).toEqual({
      title: designs[0].title,
      number: null,
      group: "System design",
      difficulty: null,
      url: `${PRIMER}#${designs[0].anchor}`,
      solutionUrl: null,
      minutes: null,
    });
    expect(v.list!.source).toBe("page");
    expect(v.list!.url).toBe(PRIMER);
  });

  it("rule 3: #user-content-load-balancer and #Load-Balancer both match the load-balancer heading", () => {
    for (const at of [`${PRIMER}#user-content-load-balancer`, `${PRIMER}#Load-Balancer`, `${PRIMER}#load%2Dbalancer`]) {
      const units = primerUnits().map((u) => (u.title === "Load balancer" ? { ...u, at } : u));
      const v = check({ answer: answer(units), pages: [primerPage], material: { url: PRIMER } });
      expect(v.refused).toBeNull();
      const lb = v.toc!.chapters.find((c) => c.title === "Load balancer")!;
      expect(lb.url).toBe(at);
      expect(lb.minutes).toBe(Math.round(576 / 230));
    }
  });

  it("rule 4: a heading unit whose title adds words to its heading is saved under the heading's own title", () => {
    const units = primerUnits().map((u) => (u.title === "Load balancer" ? { ...u, title: "Load balancer: Kubernetes ingress" } : u));
    const v = check({ answer: answer(units), pages: [primerPage], material: { url: PRIMER } });
    expect(v.refused).toBeNull();
    expect(v.toc!.chapters.map((c) => c.title)).toEqual(primerH2.map((h) => h.title));
    expect(v.toc!.chapters.find((c) => c.url === `${PRIMER}#load-balancer`)!.title).toBe("Load balancer");
  });

  it("rule 3: a relative at is read against the source's address", () => {
    const fragments = check({ answer: answer(SECTIONS.map((t) => unit(t, `#${slug(t)}`))), pages: [sectionsPage] });
    expect(fragments.refused).toBeNull();
    expect(fragments.toc!.chapters[0].url).toBe(`${REPO}#section-1`);
    const paths = check({ answer: answer([1, 2, 3].map((n) => unit(n === 3 ? "Week 3: Transformers" : n === 2 ? "Week 2: Audio features" : "Week 1: Intro", `/a/b/tree/main/week0${n}`))), pages: hubPages() });
    expect(paths.refused).toBeNull();
    expect(paths.toc!.chapters.map((c) => c.url)).toEqual([1, 2, 3].map((n) => `${REPO}/tree/main/week0${n}`));
  });

  it("rule 3: a unit on a page no tool returned, or at an anchor the page lacks, is dropped as unseen", () => {
    const units = [...sectionUnits().slice(0, 20), unit("Section 21", `${REPO}/blob/main/notes.md`), unit("Section 22", `${REPO}#section-99`)];
    const v = check({ answer: answer(units), pages: [sectionsPage] });
    expect(v.refused).toBeNull();
    expect(v.toc!.chapters.map((c) => c.title)).toEqual(SECTIONS.slice(0, 20));
    expect(v.facts).toContain("2 of 22 units point to no fetched page or heading");
  });

  it("rule 3: a non-book unit at the source page itself, beside its headings, is dropped as unseen, not sized as the whole page", () => {
    const sized = check({ answer: answer(sectionUnits()), pages: [sectionsPage] });
    const units = [...sectionUnits(), unit("a/b", REPO, { minutes: 30 }), unit("a/b", "", { minutes: 30 })];
    const v = check({ answer: answer(units), pages: [sectionsPage] });
    expect(v.refused).toBeNull();
    expect(v.toc!.chapters.map((c) => c.title)).toEqual(SECTIONS);
    expect(v.minutes).toBe(sized.minutes);
    expect(v.facts).toContain("2 of 24 units point to no fetched page or heading");
    // A unit at the source page that names one of its headings is still that heading.
    expect(check({ answer: answer([...sectionUnits().slice(1), unit("Section 1", REPO)]), pages: [sectionsPage] }).toc!.chapters.map((c) => c.title)).toEqual(SECTIONS);
  });

  it("rule 3: a unit may point at the page's final URL after a redirect", () => {
    const page = { ...sectionsPage, url: "https://git.io/abc", finalUrl: REPO };
    const v = check({ answer: answer(sectionUnits()), pages: [page], material: { url: "https://git.io/abc" } });
    expect(v.refused).toBeNull();
    expect(v.toc!.chapters).toHaveLength(22);
  });

  it("rule 4: a heading unit's title must match its heading, a linked unit's a link to its page or the page's own title", () => {
    const pages = hubPages();
    const good = [
      unit("Week 1: Intro", `${REPO}/tree/main/week01`), // the link's text
      unit("Week 2: Audio features", `${REPO}/tree/main/week02`), // contained in the link's text
      unit("Week 3: Transformers", `${REPO}/tree/main/week03`), // the page's first heading
    ];
    expect(check({ answer: answer(good), pages }).toc!.chapters.map((c) => c.title)).toEqual(["Week 1: Intro", "Week 2: Audio features", "Week 3: Transformers"]);
    const made = [...good, unit("Week 9: Diffusion", `${REPO}/tree/main/week04`)];
    expect(check({ answer: answer(made), pages }).refused).toBe("units refused: 1 of 4 titles not on the page");
    // The link's text "notebook" sits inside this title, but the rest of the title is nowhere on the page.
    const padded = [...good, unit("Week 9: Diffusion notebook", `${REPO}/tree/main/week03`)];
    expect(check({ answer: answer(padded), pages }).refused).toBe("units refused: 1 of 4 titles not on the page");
    const wrongHeading = sectionUnits().map((u, i) => (i < 3 ? { ...u, title: `Kubernetes ${i}` } : u));
    expect(check({ answer: answer(wrongHeading), pages: [sectionsPage] }).refused).toBe("units refused: 3 of 22 titles not on the page");
  });

  it("rule 4: a linked unit's title may sit in the table row or list item of a link to its page, outside that link", () => {
    const solution = (slug: string) => `${PRIMER}/blob/master/solutions/${slug}`;
    const QUESTIONS = ["Design Pastebin.com (or Bit.ly)", "Design a web crawler", "Design a hash map"];
    const slugs = ["pastebin/README.md", "web_crawler/README.md", "hash_map.ipynb"];
    const table = seen(
      PRIMER,
      readme("primer", `<h2 id="user-content-questions">Questions</h2><table>${QUESTIONS.map((q, i) => `<tr><td>${q}</td><td><a href="${solution(slugs[i])}">Solution</a></td></tr>`).join("")}</table>
        <ul><li><a href="${solution("foo.md")}">Foo</a> and <a href="${solution("bar.md")}">Bar</a></li></ul>`),
    );
    // The solution pages say nothing of their titles: a notebook GitHub draws with script.
    const pages = [table, ...[...slugs, "foo.md", "bar.md"].map((s) => bare(solution(s), { title: "solutions · GitHub", words: 55 }))];
    const practice = (title: string, slug: string) => unit(title, solution(slug), { kind: "practice" });
    const run = (units: Unit[]) => check({ answer: answer(units), pages, role: "practice", material: { url: PRIMER, practice: PRACTICE } });

    const v = run(QUESTIONS.map((q, i) => practice(q, slugs[i])));
    expect(v.refused).toBeNull();
    expect(v.list!.items.map((i) => i.title)).toEqual(QUESTIONS);
    // A row's title does not vouch for another row's link, and one link's text does not vouch for its neighbour's.
    expect(run([practice("Design a web crawler", slugs[0]), practice(QUESTIONS[2], slugs[2])]).facts).toContain("practice units refused: 1 of 2 titles not on the page");
    expect(run([practice("Foo", "bar.md"), practice(QUESTIONS[2], slugs[2])]).facts).toContain("practice units refused: 1 of 2 titles not on the page");
  });

  it("rule 5: 4 of 22 titles unseen refuses the units; 2 of 22 keeps 20", () => {
    const four = sectionUnits().map((u, i) => (i < 2 ? { ...u, title: `Invented ${i}` } : i < 4 ? { ...u, at: `${REPO}#nowhere-${i}` } : u));
    expect(check({ answer: answer(four), pages: [sectionsPage] })).toEqual({
      toc: null,
      minutes: null,
      basis: null,
      list: null,
      refused: "units refused: 4 of 22 unseen: 2 point to no fetched page or heading, 2 titles not on the page",
      facts: expect.any(Array),
    });
    const two = sectionUnits().map((u, i) => (i < 2 ? { ...u, title: `Invented ${i}` } : u));
    const v = check({ answer: answer(two), pages: [sectionsPage] });
    expect(v.refused).toBeNull();
    expect(v.toc!.chapters).toHaveLength(20);
    expect(v.facts).toContain("2 of 22 titles not on the page");
  });

  it("rule 5: units on pages no tool fetched are refused for that, not for their titles", () => {
    const [hub] = hubPages();
    const units = [1, 2, 4].map((n) => unit(`Week ${n}`, `${REPO}/tree/main/week0${n}`));
    expect(check({ answer: answer(units), pages: [hub] }).refused).toBe("units refused: 3 of 3 point to no fetched page or heading");
    const practice = [...sectionUnits(), ...units.map((u) => ({ ...u, kind: "practice" as const }))];
    const v = check({ answer: answer(practice), pages: [sectionsPage, hub], role: "both", material: { practice: PRACTICE } });
    expect(v.toc!.chapters).toHaveLength(22);
    expect(v.facts).toContain("practice units refused: 3 of 3 point to no fetched page or heading");
  });

  it("rule 6: a nested h3 inside a kept h2 unit is dropped, and so is a second unit with the same at", () => {
    const page = seen(
      REPO,
      readme("a/b", `<h2 id="user-content-alpha">Alpha</h2><p>${filler(100)}</p><h3 id="user-content-alpha-one">Alpha one</h3><p>${filler(100)}</p>${h2s(["Beta", "Gamma"], 100)}`),
    );
    const units = [unit("Alpha", `${REPO}#alpha`), unit("Alpha one", `${REPO}#alpha-one`), unit("Beta", `${REPO}#beta`), unit("Gamma", `${REPO}#gamma`), unit("Beta", `${REPO}#beta`)];
    const v = check({ answer: answer(units), pages: [page] });
    expect(v.refused).toBeNull();
    expect(v.toc!.chapters.map((c) => c.title)).toEqual(["Alpha", "Beta", "Gamma"]);
    expect(v.toc!.chapters[0].sections).toEqual(["Alpha one"]);
    expect(v.facts).toContain("2 repeated units dropped");
  });

  it("rule 7: heading units and long or timed pages are measured; short pages and PDFs keep the model's minutes", () => {
    const course = "https://example.com/course";
    const home = seen(
      course,
      `<html><head><title>Course</title></head><body><main><h1>Course</h1><ul>
        <li><a href="/video">Lecture video</a></li><li><a href="/essay">Long essay</a></li>
        <li><a href="/folder">Week folder</a></li><li><a href="/slides.pdf">Slides</a></li><li><a href="/other.pdf">Other slides</a></li></ul></main></body></html>`,
    );
    const pages = [
      home,
      bare("https://example.com/video", { title: "Lecture video", durationMinutes: 42 }),
      bare("https://example.com/essay", { title: "Long essay", words: 2300 }),
      bare("https://example.com/folder", { title: "Week folder", words: 120 }),
      bare("https://example.com/slides.pdf", { title: "Slides", pdfPages: 30 }),
      bare("https://example.com/other.pdf", { title: "Other slides", pdfPages: 12 }),
    ];
    const units = [
      unit("Lecture video", "https://example.com/video", { minutes: 5 }),
      unit("Long essay", "https://example.com/essay", { minutes: 99 }),
      unit("Week folder", "https://example.com/folder", { minutes: 25 }),
      unit("Slides", "https://example.com/slides.pdf", { minutes: 60 }),
      unit("Other slides", "https://example.com/other.pdf"),
    ];
    const v = check({ answer: answer(units), pages, material: { url: course, kind: "course" } });
    expect(v.refused).toBeNull();
    expect(v.toc!.chapters.map((c) => c.minutes)).toEqual([42, 10, 25, 60, null]);
  });

  it("a hub's week folders whose pages have 120 words each keep the model's minutes: 90, estimated", () => {
    const hub = seen(
      REPO,
      readme("a/b", `<h2 id="user-content-materials">Materials</h2><ul>${[1, 2, 3, 4].map((n) => `<li><a href="/a/b/tree/main/week0${n}">Week ${n}: Topic ${n}</a></li>`).join("")}</ul>`),
    );
    const weeks = [1, 2, 3, 4].map((n) => seen(`${REPO}/tree/main/week0${n}`, readme(`week0${n}`, `<p>${filler(120)}</p>`)));
    expect(weeks[0].words).toBe(120);
    const units = [1, 2, 3, 4].map((n) => unit(`Week ${n}: Topic ${n}`, `${REPO}/tree/main/week0${n}`, { minutes: 90, group: "Lectures" }));
    const v = check({ answer: answer(units), pages: [hub, ...weeks], material: { kind: "course" } });
    expect(v.refused).toBeNull();
    expect(v.toc!.chapters.map((c) => [c.minutes, c.url, c.group])).toEqual([1, 2, 3, 4].map((n) => [90, `${REPO}/tree/main/week0${n}`, "Lectures"]));
    expect(v.minutes).toBe(360);
    expect(v.basis).toBe("estimated");
  });

  it("rule 8: heading units covering 41% of the page are refused", () => {
    // Each section's words are its one-word title plus its filler: 14 + 14 + 13 of 100.
    const page = seen(REPO, readme("a/b", `${h2s(["Alpha", "Beta"], 13)}${h2s(["Gamma"], 12)}${h2s(["Delta"], 58)}`));
    expect(page.outline!.words).toBe(100);
    const units = ["Alpha", "Beta", "Gamma"].map((t) => unit(t, `${REPO}#${slug(t)}`));
    expect(check({ answer: answer(units), pages: [page] }).refused).toBe("units refused: cover 41% of the page");
    expect(check({ answer: answer([...units, unit("Delta", `${REPO}#delta`)]), pages: [page] }).refused).toBeNull();
  });

  it("rule 8: a source that is both counts its practice headings toward coverage, each section once", () => {
    // Alpha (400 words, Alpha drill's 300 inside it) + Beta + Gamma cover 600 of its 1000 words; Delta is left out.
    const outline = outlined(REPO, "a/b", 1000, [
      [2, "Alpha", 400],
      [3, "Alpha drill", 300],
      [2, "Beta", 100],
      [2, "Gamma", 100],
      [2, "Delta", 400],
    ]);
    const reading = ["Alpha", "Beta", "Gamma"].map((t) => unit(t, `${REPO}#${slug(t)}`));
    const both = { role: "both" as const, material: { kind: "course" as const, practice: LAB } };
    // A drill inside Alpha's section adds nothing: still 60%, and one drill makes no list, so the answer is refused.
    const nested = check({ answer: answer([...reading, unit("Alpha drill", `${REPO}#alpha-drill`, { kind: "practice" })]), pages: [outline], ...both });
    expect(nested.refused).toBe("units refused: cover 60% of the page");
    // Delta as practice covers the rest: the reading is kept, and a reading-only source with the same answer is refused.
    const units = [...reading, unit("Delta", `${REPO}#delta`, { kind: "practice" })];
    expect(check({ answer: answer(units), pages: [outline], ...both }).toc!.chapters.map((c) => c.title)).toEqual(["Alpha", "Beta", "Gamma"]);
    expect(check({ answer: answer(units), pages: [outline], material: { kind: "course", practice: LAB } }).refused).toBe("units refused: cover 60% of the page");
  });

  it("aieng-1 Recipe Bot: one stray reading unit beside five lab steps drops the reading and keeps the steps", () => {
    // The finder's answer, as calls.json logged it: five steps as practice and the page's Recap as reading.
    const v = check({ answer: RECIPE_ANSWER, pages: [recipePage()], role: "both", material: { url: RECIPE, kind: "course", practice: { ...LAB, items: 5, minutes: 25 } } });
    expect(v.refused).toBeNull();
    expect(v.toc).toBeNull();
    expect(v.minutes).toBeNull();
    expect(v.basis).toBeNull();
    expect(v.list!.url).toBe(RECIPE);
    expect(v.list!.items.map((i) => [i.title, i.url])).toEqual(RECIPE_STEPS.map(([t]) => [t, `${RECIPE}#${slug(t)}`]));
    // With the steps counted the units cover 85% of the page; one reading unit is still too few for a chapter list.
    expect(v.facts).toContain("reading units dropped: 1 reading units, fewer than 3");
    // Read alone, Recap covers what the eval saw: 4%.
    expect(check({ answer: RECIPE_ANSWER, pages: [recipePage()], material: { url: RECIPE, kind: "course" } }).refused).toBe("units refused: cover 4% of the page");
  });

  it("unseen reading units drop the reading and keep the practice units, and refuse an answer with no list", () => {
    // Recap points at an anchor the page lacks: 1 of 1 reading units unseen.
    const units = [...RECIPE_ANSWER.units.slice(0, 5), unit("Recap", `${RECIPE}#summary`)];
    const material = { url: RECIPE, kind: "course" as const, practice: LAB };
    const v = check({ answer: answer(units), pages: [recipePage()], role: "both", material });
    expect(v.refused).toBeNull();
    expect(v.toc).toBeNull();
    expect(v.list!.items).toHaveLength(5);
    expect(v.facts).toContain("reading units dropped: 1 of 1 point to no fetched page or heading");
    expect(check({ answer: answer(units.slice(3)), pages: [recipePage()], role: "both", material }).refused).toBe("units refused: 1 of 1 point to no fetched page or heading");
  });

  it("a reading answer that fails coverage is dropped, and the practice units stay a list", () => {
    const units = [...RECIPE_ANSWER.units.slice(0, 3), RECIPE_ANSWER.units[5]];
    const v = check({ answer: answer(units), pages: [recipePage()], role: "both", material: { url: RECIPE, kind: "course", practice: LAB } });
    expect(v.refused).toBeNull();
    expect(v.toc).toBeNull();
    expect(v.list!.items.map((i) => i.title)).toEqual(RECIPE_STEPS.slice(0, 3).map(([t]) => t));
    expect(v.facts).toContain("reading units dropped: cover 53% of the page");
  });

  it("aieng-1 interview questions: practice headings lift the old answer's 66%, and questions as practice make the list", () => {
    const material = { url: INTERVIEW, kind: "course" as const, practice: { format: "recall" as const, items: 10, perItemMinutes: 3, minutes: 30, answers: true } };
    // The finder's answer, as calls.json logged it: the four question groups as reading.
    expect(check({ answer: INTERVIEW_ANSWER, pages: [interviewPage()], material }).refused).toBe("units refused: cover 66% of the page");
    const old = check({ answer: INTERVIEW_ANSWER, pages: [interviewPage()], role: "both", material });
    expect(old.refused).toBeNull();
    expect(old.toc!.chapters).toHaveLength(7);
    // The answer the tightened prompt asks for: the question groups are practice, and `items` read the page's questions.
    const units = INTERVIEW_ANSWER.units.map((u) => (u.group === "The questions, with model answers" ? { ...u, kind: "practice" as const } : u));
    const questions: PracticeList = {
      url: INTERVIEW,
      source: "page",
      items: INTERVIEW_QUESTIONS.map(([group, title]) => ({ title, number: null, group, difficulty: null, url: null, solutionUrl: null, minutes: null })),
    };
    const v = check({ answer: answer(units, { listUrl: INTERVIEW }), pages: [interviewPage()], role: "both", material, lists: [questions] });
    expect(v.refused).toBeNull();
    expect(v.toc!.chapters.map((c) => c.title)).toEqual(["The take-home project: what reviewers actually check", "The behavioral round: narrating a project", "FAQ"]);
    expect(v.list!.items.map((i) => i.title)).toEqual(INTERVIEW_QUESTIONS.map(([, q]) => q));
  });

  it("aieng-2 RAG course: module units whose lesson pages are one sign-in help page keep the model's minutes, not 3 each", () => {
    // As the draft saw it: the course page links each module, and every lesson address returns the same help page.
    const COURSE = "https://www.deeplearning.ai/courses/retrieval-augmented-generation";
    const LESSONS = "https://learn.deeplearning.ai/courses/retrieval-augmented-generation/lesson";
    const modules = ["RAG Overview", "Information Retrieval and Search Foundations", "Information Retrieval with Vector Databases", "LLMs and Text Generation", "RAG Systems in Production"];
    const at = (i: number) => `${LESSONS}/m${i + 1}/module-${i + 1}-introduction`;
    const course = seen(COURSE, `<html><head><title>RAG</title></head><body><main><h1>Retrieval Augmented Generation (RAG)</h1><p>${filler(400)}</p><ul>${modules.map((m, i) => `<li><a href="${at(i)}">${m}</a></li>`).join("")}</ul></main></body></html>`);
    const help = `<html><head><title>Retrieval Augmented Generation (RAG) - DeepLearning.AI</title></head><body><main><h2>Reset User Workspace</h2><p>${filler(700)}</p></main></body></html>`;
    const lessons = modules.map((_, i) => seen(at(i), help));
    const units = modules.map((m, i) => unit(m, at(i), { group: `Module ${i + 1}`, minutes: 260 }));
    const material = { url: COURSE, kind: "course" as const, practice: { ...LAB, items: 9, minutes: 45 } };

    const v = check({ answer: answer(units), pages: [course, ...lessons], role: "both", material });
    expect(v.refused).toBeNull();
    expect(v.toc!.chapters.map((c) => [c.title, c.minutes])).toEqual(modules.map((m) => [m, 260]));
    expect(v.minutes).toBe(1300);
    expect(v.basis).toBe("estimated");
    expect(v.facts).toContain("5 of 5 units point to pages that show the same text as one another: not measured");

    // The same modules on lesson pages of their own are measured from them.
    const own = modules.map((m, i) => seen(at(i), help.replace("Reset User Workspace", m)));
    const measured = check({ answer: answer(units), pages: [course, ...own], role: "both", material });
    expect(measured.toc!.chapters.map((c) => c.title)).toEqual(modules);
    expect(measured.basis).toBe("measured");
    expect(measured.toc!.chapters.every((c) => c.minutes !== null && c.minutes < 10)).toBe(true);

    // Two addresses alike (a lesson and its print view) are a page twice, not a wall: each is measured.
    const print = (i: number) => `${at(i)}/print`;
    const pair = [seen(at(0), help.replace("Reset User Workspace", modules[0])), seen(print(0), help.replace("Reset User Workspace", modules[0])), own[1]];
    const twoUnits = [
      unit(modules[0], at(0), { group: "Module 1", minutes: 260 }),
      unit(modules[0], print(0), { group: "Module 2", minutes: 260 }),
      unit(modules[1], at(1), { group: "Module 3", minutes: 260 }),
    ];
    const twice = check({ answer: answer(twoUnits), pages: [course, ...pair], role: "both", material });
    expect(twice.refused).toBeNull();
    expect(twice.facts.some((f) => f.includes("show the same text"))).toBe(false);
    expect(twice.toc!.chapters.every((c) => c.minutes !== null && c.minutes < 10)).toBe(true);
  });

  it("rule 4b: practice items whose pages all show one script shell keep their titles from the list", () => {
    const LIST = "https://example.com/problems";
    const titles = ["Two Sum", "Valid Anagram", "Group Anagrams"];
    const at = (i: number) => `https://leetcode.com/problems/p${i}/`;
    const list = seen(LIST, `<html><body><main><h1>Problems</h1><ul>${titles.map((t, i) => `<li><a href="${at(i)}">${t}</a></li>`).join("")}</ul></main></body></html>`);
    const shell = `<html><head><title>LeetCode</title></head><body><main><p>${filler(80)}</p></main></body></html>`;
    const pages = [list, ...titles.map((_, i) => seen(at(i), shell))];
    const v = check({
      answer: answer(titles.map((t, i) => unit(t, at(i), { kind: "practice" }))),
      pages,
      role: "practice",
      material: { url: LIST, practice: { format: "problem-set", items: 3, perItemMinutes: 20, minutes: 60, answers: false } },
    });
    expect(v.refused).toBeNull();
    expect(v.list!.items.map((i) => i.title)).toEqual(titles);
  });

  it("rule 9: reading units are put in page order, a linked unit after the heading it sits under", () => {
    const page = seen(
      REPO,
      readme("a/b", `${h2s(["Alpha"], 100)}<h2 id="user-content-beta">Beta</h2><p>${filler(100)} <a href="https://example.com/extra">Extra reading</a></p>${h2s(["Gamma"], 100)}`),
    );
    const extra = bare("https://example.com/extra", { title: "Extra reading", words: 1150 });
    const units = [unit("Gamma", `${REPO}#gamma`), unit("Extra reading", "https://example.com/extra"), unit("Alpha", `${REPO}#alpha`), unit("Beta", `${REPO}#beta`)];
    const v = check({ answer: answer(units), pages: [page, extra] });
    expect(v.refused).toBeNull();
    expect(v.toc!.chapters.map((c) => [c.title, c.minutes])).toEqual([["Alpha", 1], ["Beta", 1], ["Extra reading", 5], ["Gamma", 1]]);
  });

  it("rule 9: 41 reading units are refused, and so are 2", () => {
    const titles = Array.from({ length: 41 }, (_, i) => `Part ${i + 1}`);
    const page = seen(REPO, readme("a/b", h2s(titles, 50)));
    const units = titles.map((t) => unit(t, `${REPO}#${slug(t)}`));
    expect(check({ answer: answer(units), pages: [page] }).refused).toBe("units refused: 41 reading units, more than 40");
    const small = seen(REPO, readme("a/b", h2s(["Alpha", "Beta"], 100)));
    expect(check({ answer: answer([unit("Alpha", `${REPO}#alpha`), unit("Beta", `${REPO}#beta`)]), pages: [small] }).refused).toBe("units refused: 2 reading units, fewer than 3");
  });

  it("rule 10: a book's chapters on a contents page get withChapterSizes minutes and minutes: null in the verdict", () => {
    const SLP = "https://web.stanford.edu/~jurafsky/slp3/";
    const toc = seen(SLP, fixture("book-toc"));
    const titles = ["Introduction", "Words and Tokens", "N-gram Language Models", "Logistic Regression and Text Classification", "Embeddings", "Neural Networks", "Transformers and Pretraining", "Post-training", "Masked Language Models", "Interpretability"];
    const units = [...titles.map((t) => unit(t, SLP, { minutes: 300 })), unit("Quantum Chromodynamics", SLP)];
    const v = check({ answer: answer(units), pages: [toc], material: { url: SLP, kind: "book", minutes: 1200, minutesBasis: "measured" } });
    expect(v.refused).toBeNull();
    expect(v.toc!.url).toBe(SLP);
    expect(v.toc!.chapters.map((c) => [c.title, c.minutes, c.url])).toEqual(titles.map((t) => [t, 120, null]));
    expect(v.minutes).toBeNull();
    expect(v.basis).toBeNull();
    expect(v.facts).toContain("1 of 11 titles not on the page");
  });

  it("rule 10: an uncatalogued book's estimated size is never shared out as chapter minutes", () => {
    const BOOK = "https://example.com/book";
    const titles = ["The Shape of Data", "Counting Things", "Drawing Lines"];
    const contents = seen(BOOK, `<html><head><title>A Book</title></head><body><main><h1>Contents</h1><ol>${titles.map((t) => `<li>${t}</li>`).join("")}</ol></main></body></html>`);
    const v = check({ answer: answer(titles.map((t) => unit(t, BOOK, { minutes: 200 }))), pages: [contents], material: { url: BOOK, kind: "book", minutes: 600, minutesBasis: "estimated" } });
    expect(v.refused).toBeNull();
    expect(v.toc!.chapters.map((c) => [c.title, c.minutes])).toEqual(titles.map((t) => [t, null]));
    expect(v.minutes).toBeNull();
  });

  it("rule 10: a book whose chapters each point at their own fetched page keeps its contents page as the toc's url", () => {
    const BOOK = "https://example.com/book";
    const titles = ["The Shape of Data", "Counting Things", "Drawing Lines"];
    const contents = seen(BOOK, `<html><head><title>A Book</title></head><body><main><h1>Contents</h1><ol>${titles.map((t, i) => `<li><a href="/book/ch${i + 1}">${t}</a></li>`).join("")}</ol></main></body></html>`);
    const chapters = titles.map((t, i) => bare(`${BOOK}/ch${i + 1}`, { title: t, text: `${t}\n${filler(50)}` }));
    const v = check({ answer: answer(titles.map((t, i) => unit(t, `${BOOK}/ch${i + 1}`))), pages: [contents, ...chapters], material: { url: BOOK, kind: "book", minutes: 300, minutesBasis: "measured" } });
    expect(v.refused).toBeNull();
    expect(v.toc!.url).toBe(BOOK);
    expect(v.toc!.chapters.map((c) => [c.title, c.url, c.minutes])).toEqual(titles.map((t, i) => [t, `${BOOK}/ch${i + 1}`, 100]));
  });

  it("rule 11: the toc carries sections, the unit's url when it is not the toc's, and a clipped group", () => {
    const page = seen(
      REPO,
      readme(
        "a/b",
        `<h2 id="user-content-alpha">Alpha</h2><p>${filler(50)}</p><h3 id="user-content-a1">A1</h3><p>${filler(50)}</p><h4 id="user-content-a1x">A1x</h4><p>${filler(50)}</p>` +
          `<h3 id="user-content-summary">Summary</h3><p>${filler(50)}</p><h3 id="user-content-a2">A2</h3><p>${filler(50)}</p>${h2s(["Beta", "Gamma"], 200)}`,
      ),
    );
    const long = "G".repeat(200);
    const units = [unit("Alpha", `${REPO}#alpha`, { group: long }), unit("Beta", REPO), unit("Gamma", `${REPO}#gamma`)];
    const v = check({ answer: answer(units), pages: [page] });
    expect(v.refused).toBeNull();
    expect(chapterListSchema.safeParse(v.toc).success).toBe(true);
    expect(v.toc).toMatchObject({ source: "page", url: REPO, printPages: false, end: null });
    expect(v.toc!.chapters[0]).toEqual({ n: null, title: "Alpha", page: null, minutes: 1, sections: ["A1", "A2"], url: `${REPO}#alpha`, group: `${"G".repeat(119)}…` });
    expect(v.toc!.chapters[1]).toMatchObject({ title: "Beta", url: null, group: null, sections: [] });
  });

  it("rule 12: the new size is the units' sum when every unit has minutes, and null when any lacks them", () => {
    const pages = [
      seen("https://example.com/c", `<html><body><main><a href="/a">Part A</a><a href="/b">Part B</a><a href="/c2">Part C</a></main></body></html>`),
      bare("https://example.com/a", { title: "Part A", words: 2300 }),
      bare("https://example.com/b", { title: "Part B", durationMinutes: 30 }),
      bare("https://example.com/c2", { title: "Part C", words: 690 }),
    ];
    const units = [unit("Part A", "https://example.com/a"), unit("Part B", "https://example.com/b"), unit("Part C", "https://example.com/c2")];
    const measured = check({ answer: answer(units), pages, material: { url: "https://example.com/c", kind: "course" } });
    expect([measured.minutes, measured.basis]).toEqual([43, "measured"]);
    const short = [...pages.slice(0, 3), bare("https://example.com/c2", { title: "Part C", words: 100 })];
    const estimated = check({ answer: answer(units.map((u, i) => (i === 2 ? { ...u, minutes: 20 } : u))), pages: short, material: { url: "https://example.com/c", kind: "course" } });
    expect([estimated.minutes, estimated.basis]).toEqual([60, "estimated"]);
    const unknown = check({ answer: answer(units), pages: short, material: { url: "https://example.com/c", kind: "course" } });
    expect(unknown.toc!.chapters).toHaveLength(3);
    expect([unknown.minutes, unknown.basis]).toEqual([null, null]);
  });

  it("the primer's 29 h2 sections are measured: minutes within 2 of the sum of their sections", () => {
    const v = check({ answer: answer(primerUnits()), pages: [primerPage], material: { url: PRIMER } });
    expect(v.refused).toBeNull();
    expect(primerH2).toHaveLength(29);
    expect(v.toc!.chapters).toHaveLength(29);
    expect(v.basis).toBe("measured");
    const sum = primerH2.reduce((s, h) => s + Math.max(1, Math.round(h.words / 230)), 0);
    expect(Math.abs(v.minutes! - sum)).toBeLessThanOrEqual(2);
    expect(v.toc!.chapters[0].url).toBe(`${PRIMER}#motivation`);
  });

  it("rule 13: the items tool's list is used when listUrl names it, and only for a role with practice", () => {
    const listUrl = "https://example.com/problems";
    const problems = ["Two Sum", "Valid Anagram", "Group Anagrams", "Top K Frequent Elements"];
    const page = bare(listUrl, { title: "Problems", text: problems.join("\n") });
    const list: PracticeList = {
      source: "page",
      url: listUrl,
      items: problems.map((title) => ({ title, number: null, group: null, difficulty: null, url: null, solutionUrl: null, minutes: null })),
    };
    const withUnits = check({
      answer: answer(sectionUnits(), { listUrl: `${listUrl}/` }),
      pages: [sectionsPage, page],
      role: "both",
      material: { practice: PRACTICE },
      lists: [list],
    });
    expect(withUnits.toc!.chapters).toHaveLength(22);
    expect(withUnits.list!.items.map((i) => i.title)).toEqual(problems);
    const readRole = check({ answer: answer(sectionUnits(), { listUrl }), pages: [sectionsPage, page], role: "read", material: { practice: PRACTICE }, lists: [list] });
    expect(readRole.toc!.chapters).toHaveLength(22);
    expect(readRole.list).toBeNull();
    expect(check({ answer: answer([], { whole: true, listUrl }), pages: [page], role: "read", lists: [list] }).list).toBeNull();
  });

  it("rule 1: a whole practice-role answer still returns the items tool's list its listUrl names", () => {
    const listUrl = "https://neetcode.io/practice";
    const problems = ["Two Sum", "Valid Anagram", "Group Anagrams", "Top K Frequent Elements"];
    const page = bare(listUrl, { title: "NeetCode 150", text: problems.join("\n") });
    const list: PracticeList = {
      source: "page",
      url: listUrl,
      items: problems.map((title) => ({ title, number: null, group: null, difficulty: null, url: null, solutionUrl: null, minutes: null })),
    };
    const v = check({ answer: answer([], { whole: true, listUrl }), pages: [page], role: "practice", material: { url: listUrl, practice: PRACTICE }, lists: [list] });
    expect(v.toc).toBeNull();
    expect(v.refused).toBeNull();
    expect([v.minutes, v.basis]).toEqual([null, null]);
    expect(v.list).toEqual(list);
    expect(v.facts[0]).toBe("whole");
  });

  it("rule 5: mostly invented practice titles keep the reading toc and make no practice-units list", () => {
    const units = [
      ...sectionUnits(),
      unit("Section 1", `${REPO}#section-1`, { kind: "practice" }),
      ...[1, 2, 3].map((i) => unit(`Invented lab ${i}`, `${REPO}#section-${i + 1}`, { kind: "practice" })),
    ];
    const v = check({ answer: answer(units), pages: [sectionsPage], role: "both", material: { practice: PRACTICE } });
    expect(v.refused).toBeNull();
    expect(v.toc!.chapters).toHaveLength(22);
    expect([v.minutes, v.basis]).toEqual([22, "measured"]);
    expect(v.list).toBeNull();
    expect(v.facts).toContain("practice units refused: 3 of 4 titles not on the page");
  });

  it("rule 13: practice units that fail the item check never refuse the reading toc", () => {
    const units = [...sectionUnits().slice(0, 20), unit("Section 21", `${REPO}#section-21`, { kind: "practice" }), unit("Section 22", `${REPO}#section-22`, { kind: "practice" })];
    const v = check({ answer: answer(units), pages: [sectionsPage], role: "both", material: { practice: PRACTICE } });
    expect(v.refused).toBeNull();
    expect(v.toc!.chapters).toHaveLength(20);
    expect(v.list).toBeNull(); // two items are fewer than MIN_PRACTICE_ITEMS
  });

  // Runs 5 and 6: the finder answered NeetCode-Solutions' 18 topic sections as practice units, which became 18 one-minute
  // "problems", and the plan's problem-set share fell to 1%.
  const NEETCODE = "https://github.com/mdmzfzl/NeetCode-Solutions";
  const neetcodePage = seen(NEETCODE, fixture("github-problem-table"));
  const topics = neetcodePage.outline!.headings.filter((h) => h.level === 2 && h.links.length > 2);
  const PROBLEMS: MaterialPractice = { format: "problem-set", items: 150, perItemMinutes: 10, minutes: null, answers: true };

  it("rule 13: practice units that are sections of a problem table become the problems in their rows", () => {
    const units = topics.map((h) => unit(h.title, `${NEETCODE}#${h.anchor}`, { kind: "practice" }));
    const v = check({ answer: answer(units), pages: [neetcodePage], role: "practice", material: { url: NEETCODE, practice: PROBLEMS } });
    expect(topics).toHaveLength(18);
    expect(v.refused).toBeNull();
    expect(v.list!.items).toHaveLength(150);
    expect(v.list!.items[0]).toEqual({
      title: "Contains Duplicate",
      number: "217",
      group: "Arrays & Hashing",
      difficulty: "easy",
      url: "https://leetcode.com/problems/contains-duplicate/",
      solutionUrl: `${NEETCODE}/blob/main/01_Arrays_&_Hashing/01_Contains_Duplicate/0217-contains-duplicate.cpp`,
      minutes: null,
    });
    expect(v.list!.items.find((i) => i.title === "Two Sum II")).toMatchObject({ number: "167", group: "Two Pointers", difficulty: "medium" });
    expect(new Set(v.list!.items.map((i) => i.group)).size).toBe(18);
    expect(v.facts).toContain("practice units: 150 items, from the rows of 18 sections");
  });

  it("rule 13: a row whose link is a label (Solution, Problem, Video) takes its title from the row's own text", () => {
    // dipjul/NeetCode-150: "| Contains Duplicate | [Solution](…) |" read as 18 items all titled "Solution".
    const row = (cells: string) => `<tr>${cells}</tr>`;
    const solutionOnly = ["Contains Duplicate", "Valid Anagram", "Two Sum"].map((t, i) => row(`<td>${t}</td><td><a href="${REPO}/blob/main/01/0${i + 1}.md">Solution</a></td>`));
    const labelled = [["1", "Two Sum", "Easy"], ["15", "3Sum", "Medium"], ["42", "Trapping Rain Water", "Hard"]].map(([n, t, d]) =>
      row(`<td>${n}</td><td>${t}</td><td>${d}</td><td><a href="https://leetcode.com/problems/${slug(t)}/">Problem</a></td><td><a href="https://www.youtube.com/watch?v=${slug(t)}">Video</a></td>`),
    );
    const page = seen(REPO, readme("a/b", `<h2 id="user-content-arrays">Arrays</h2><table>${solutionOnly.join("")}</table><h2 id="user-content-pointers">Pointers</h2><table>${labelled.join("")}</table>`));
    const units = ["Arrays", "Pointers"].map((t) => unit(t, `${REPO}#${t.toLowerCase()}`, { kind: "practice" }));
    const v = check({ answer: answer(units), pages: [page], role: "practice", material: { practice: PRACTICE } });

    expect(v.list!.items.map((i) => i.title)).toEqual(["Contains Duplicate", "Valid Anagram", "Two Sum", "Two Sum", "3Sum", "Trapping Rain Water"]);
    // A solution label is the solution, not the problem.
    expect(v.list!.items[0]).toMatchObject({ group: "Arrays", url: null, solutionUrl: `${REPO}/blob/main/01/01.md`, number: null, difficulty: null });
    expect(v.list!.items[5]).toMatchObject({
      group: "Pointers",
      number: "42",
      difficulty: "hard",
      url: "https://leetcode.com/problems/trapping-rain-water/",
      solutionUrl: "https://www.youtube.com/watch?v=trapping-rain-water",
    });
  });

  it("rule 13: a practice section with fewer than three rows stays one item, and no practice item is sized by its words", () => {
    const one = topics.find((h) => h.title === "Tries")!;
    const page = seen(REPO, readme("a/b", `${h2s(["Lab one", "Lab two"], 400)}<h2 id="user-content-tries">Tries</h2><table>${["Trie", "Word Dictionary"].map((t, i) => `<tr><td>${i + 1}</td><td><a href="https://leetcode.com/problems/${slug(t)}/">${t}</a></td></tr>`).join("")}</table>`));
    const units = ["Lab one", "Lab two", "Tries"].map((t) => unit(t, `${REPO}#${slug(t)}`, { kind: "practice", minutes: 45 }));
    const v = check({ answer: answer(units), pages: [page], role: "practice", material: { practice: PRACTICE } });
    expect(one.title).toBe("Tries");
    expect(v.list!.items.map((i) => [i.title, i.minutes])).toEqual([["Lab one", null], ["Lab two", null], ["Tries", null]]);
    expect(v.facts).toContain("practice units: 3 items");
  });
});

describe("citedUnfetched", () => {
  it("lists, once each, the pages the answer's units cite that a fetched page links to but no tool fetched", () => {
    const [hub] = hubPages();
    const units = [
      unit("Week 1: Intro", "/a/b/tree/main/week01"),
      unit("Week 2: Audio features", `${REPO}/tree/main/week02#setup`),
      unit("Week 2: Audio features and spectrograms", "https://www.github.com/a/b/tree/main/week02/"),
      unit("Weeks", `${REPO}#weeks`),
      unit("Week 9: Diffusion", `${REPO}/tree/main/week09`),
      unit("Week 4: Vocoders", `${REPO}/tree/main/week04`, { kind: "practice" }),
    ];
    expect(citedUnfetched(answer(units), "read", REPO, [hub])).toEqual([`${REPO}/tree/main/week01`, `${REPO}/tree/main/week02`]);
    expect(citedUnfetched(answer(units), "both", REPO, [hub])).toEqual([`${REPO}/tree/main/week01`, `${REPO}/tree/main/week02`, `${REPO}/tree/main/week04`]);
    expect(citedUnfetched(answer(units), "read", REPO, hubPages())).toEqual([]);
    expect(citedUnfetched(answer(units, { whole: true }), "read", REPO, [hub])).toEqual([]);
  });
});

describe("withoutFineToc", () => {
  /** An essay of nine headings, two of two minutes and seven of one: 11 minutes in all. */
  const ESSAY = "https://example.com/blog/senior-interviews";
  const ESSAY_HEADINGS: [number, string, number][] = [
    [2, "Why senior loops differ", 400],
    [2, "Coding rounds", 400],
    ...["System design", "Behavioral", "Project deep dive", "Leadership", "Questions to ask", "Negotiation", "Closing"].map((t): [number, string, number] => [2, t, 250]),
  ];
  const essayPage = () => outlined(ESSAY, "Senior interviews", 2600, ESSAY_HEADINGS);
  const essayUnits = () => ESSAY_HEADINGS.map(([, t]) => unit(t, `${ESSAY}#${slug(t)}`));

  it("the System Design Primer's 29 sections, about 2 min each, make no list and keep their measured 59 min", () => {
    const checked = check({ answer: answer(primerUnits()), pages: [primerPage], material: { url: PRIMER } });
    expect(checked.toc!.chapters).toHaveLength(29);
    const v = withoutFineToc(checked, "repo");
    expect(v).toMatchObject({ toc: null, minutes: 59, basis: "measured", list: null, refused: null });
    expect(v.facts).toEqual([...checked.facts, "reading units too small to list: 29 units, 59 min in all; the source is read whole"]);
  });

  it("an 11-minute essay with nine headings is read whole, at its measured size", () => {
    const checked = check({ answer: answer(essayUnits()), pages: [essayPage()], material: { url: ESSAY } });
    expect(checked.toc!.chapters.map((c) => c.minutes)).toEqual([2, 2, 1, 1, 1, 1, 1, 1, 1]);
    expect(withoutFineToc(checked, "essay")).toMatchObject({ toc: null, minutes: 11, basis: "measured", refused: null });
  });

  it("keeps a list of units long enough to read one at a time, and a book's chapters", () => {
    const long = seen(REPO, readme("a/b", h2s(["Alpha", "Beta", "Gamma", "Delta", "Epsilon", "Zeta"], 1200)));
    const checked = check({ answer: answer(["Alpha", "Beta", "Gamma", "Delta", "Epsilon", "Zeta"].map((t) => unit(t, `${REPO}#${slug(t)}`))), pages: [long] });
    expect(checked.toc!.chapters.map((c) => c.minutes)).toEqual([5, 5, 5, 5, 5, 5]);
    expect(withoutFineToc(checked, "repo")).toBe(checked);
    const book: UnitsVerdict = { ...checked, toc: { ...checked.toc!, chapters: checked.toc!.chapters.map((c) => ({ ...c, minutes: 1 })) } };
    expect(withoutFineToc(book, "book")).toBe(book);
  });

  it("keeps a hub's list of short linked pages: each unit's link would go with it, leaving the plan the hub's index", () => {
    // The course hub's first three weeks, as notes of about 4 min each: 12 min in all.
    const week = (n: number, heading: string) => seen(`${REPO}/tree/main/week0${n}`, readme(`week0${n}`, `<h1>${heading}</h1><p>${filler(900)}</p>`));
    const pages = [hubPages()[0], week(1, "Intro"), week(2, "Audio"), week(3, "Week 3: Transformers")];
    const titles = ["Week 1: Intro", "Week 2: Audio features", "Week 3: Transformers"];
    const linked = check({ answer: answer(titles.map((t, i) => unit(t, `/a/b/tree/main/week0${i + 1}`))), pages });
    expect(linked.toc!.chapters.map((c) => [c.minutes, c.url])).toEqual([1, 2, 3].map((n) => [4, `${REPO}/tree/main/week0${n}`]));
    expect(withoutFineToc(linked, "repo")).toBe(linked);
  });

  it("drops only the reading list: a practice list beside it, and a verdict without a list, stay as they are", () => {
    const checked = check({ answer: answer(essayUnits()), pages: [essayPage()], material: { url: ESSAY } });
    const list = { url: ESSAY, source: "page" as const, items: [] } as unknown as PracticeList;
    expect(withoutFineToc({ ...checked, list }, "essay").list).toBe(list);
    const refused = check({ answer: answer([unit("Alpha", `${REPO}#alpha`)]), pages: [sectionsPage] });
    expect(withoutFineToc(refused, "repo")).toBe(refused);
  });
});
