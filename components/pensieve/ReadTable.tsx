import { Fragment } from "react";
import { budgetCeiling } from "@/lib/materials";
import { chapterRuns } from "@/lib/materialUses";
import { PRACTICE_REGISTRY, type PracticeFormat } from "@/lib/practice";
import { formatDuration } from "@/lib/researchProgress";
import { shortTitle } from "@/lib/shortTitle";
import { chapterAt, type Chapter, type Material, type MaterialRef, type MaterialTier, type PracticeCover, type PracticeItem, type PracticeRef, type RefActivity } from "@/lib/schemas/material";
import { cn } from "@/lib/utils";

export interface ReadRow {
  material: Material;
  tier: MaterialTier;
  minutes: number | null;
  /** The part: a chapter's sections, or the part of a resource without chapters. */
  note: string | null;
  /** The chapter this row reads, from the book's list; null for a whole resource. */
  chapter: Chapter | null;
  activity: RefActivity;
  /** Unique within a node: material id and chapter position. */
  key: string;
}

/** A practice row of a unit's Do table: what to do, how long, how it is finished, and where it comes from. */
export interface PracticeRow {
  format: PracticeFormat;
  /** The format's name on its pill: "Problems", "Recall". */
  label: string;
  task: string;
  /** How the learner knows it is finished; empty for a split week's reservation, which has none. */
  done: string;
  minutes: number;
  /** The source the row is from, or the reading a generated recall row was made from; null for a generated row. */
  material: Material | null;
  generated: boolean;
  /** True on a row from the learner's imported plan file, which names that file as its source. */
  imported: boolean;
  /** The item of the source's list this row is, when it names one; null for any other practice row. */
  item: PracticeItem | null;
  /** 1-based position of the row's item in its source's list; null without one. */
  itemFrom: number | null;
  /** Unique within a node. */
  key: string;
}

const TIER_RANK: Record<MaterialTier, number> = { must: 0, should: 1 };

/** Must rows before should rows; a stable sort keeps the plan's own order within a tier. */
export function byTier(a: { tier: MaterialTier }, b: { tier: MaterialTier }): number {
  return TIER_RANK[a.tier] - TIER_RANK[b.tier];
}

/** A node's Read table rows, must first, skipping references to materials that are not in the list. */
export function readRowsFor(refs: MaterialRef[] | undefined, byId: ReadonlyMap<string, Material>): ReadRow[] {
  const seen = new Map<string, number>();
  return (refs ?? [])
    .flatMap((r) => {
      const material = byId.get(r.id);
      if (!material) return [];
      // One material read twice (an imported plan's note per row) would share a key: later ones count up.
      const base = `${r.id}#${r.chapter ?? 0}`;
      const n = (seen.get(base) ?? 0) + 1;
      seen.set(base, n);
      return [{ material, tier: r.tier, minutes: r.minutes, note: r.note, chapter: chapterAt(material.toc, r.chapter), activity: r.activity ?? "read", key: n === 1 ? base : `${base}#${n}` }];
    })
    .sort(byTier);
}

/** A node's Do table rows in the plan's order, skipping rows whose source is not in the list. */
export function practiceRowsFor(refs: PracticeRef[] | undefined, byId: ReadonlyMap<string, Material>): PracticeRow[] {
  return (refs ?? []).flatMap((r, i) => {
    const material = r.id === null ? null : (byId.get(r.id) ?? null);
    if (r.id !== null && !material) return [];
    return [{ format: r.format, label: PRACTICE_REGISTRY[r.format].label, task: r.task, done: r.done, minutes: r.minutes, material, generated: r.generated, imported: r.imported === true, item: itemOf(r, material), itemFrom: r.itemFrom ?? null, key: `${r.format}#${r.id ?? "generated"}#${i}` }];
  });
}

/** The listed item a row is: one item by position in its source's list; null for a run, a row without a position, or past the list. */
function itemOf(r: Pick<PracticeRef, "itemFrom" | "itemTo">, material: Material | null): PracticeItem | null {
  if (!r.itemFrom || (r.itemTo ?? r.itemFrom) !== r.itemFrom) return null;
  return material?.practice?.list?.items[r.itemFrom - 1] ?? null;
}

/** "49. Group Anagrams", or the title alone for an item with no number. */
export function itemLabel(item: Pick<PracticeItem, "number" | "title">): string {
  return item.number ? `${item.number}. ${item.title}` : item.title;
}

/** A split week's kept practice reservations as Do rows. Only reservations that carry a task and minutes show; they have no done line. */
export function coverPracticeRows(covers: PracticeCover[] | undefined, byId: ReadonlyMap<string, Material>): PracticeRow[] {
  return practiceRowsFor(
    (covers ?? []).flatMap((c) =>
      // A cover keeps its row's id, so a generated recall row carries its reading's id: only a practice source of the
      // cover's own format is not generated, since a book can be reading and serve another format too.
      c.task && c.minutes ? [{ format: c.format, id: c.id, task: c.task, done: "", minutes: c.minutes, generated: c.id === null || byId.get(c.id)?.practice?.format !== c.format, ...(c.imported ? { imported: true } : {}) }] : [],
    ),
    byId,
  );
}

export function sumPracticeMinutes(rows: PracticeRow[]): number {
  return rows.reduce((t, r) => t + r.minutes, 0);
}

/** "Ch. 2 Understanding Foundation Models", or the title alone for an unnumbered chapter. */
export function chapterLabel(chapter: Pick<Chapter, "n" | "title">): string {
  return chapter.n !== null ? `Ch. ${chapter.n} ${chapter.title}` : chapter.title;
}

/** What a row reads, as a phrase after the title: "Ch. 2 …", "Review of Ch. 2 …", "Review"; null for a plain whole read. */
export function partLabel(row: Pick<ReadRow, "chapter" | "activity">): string | null {
  const review = row.activity === "review";
  if (row.chapter) return `${review ? "Review of " : ""}${chapterLabel(row.chapter)}`;
  return review ? "Review" : null;
}

const REVIEW_HINT = "A second pass over something an earlier unit read: recap, not new reading.";

/**
 * A row as a day card's subtitle, kept to one line: the chapter by number ("Ch. 1", "Review of ch. 2"; the title when the
 * chapter has no number, or for a resource without chapters), then the sections or part from the note.
 */
export function rowBrief(row: Pick<ReadRow, "material" | "chapter" | "activity" | "note">): { head: string; detail: string | null } {
  const review = row.activity === "review";
  const chapter = row.chapter;
  let head: string;
  if (chapter) head = `${review ? "Review of " : ""}${chapter.n !== null ? `${review ? "ch." : "Ch."} ${chapter.n}` : chapter.title}`;
  else head = review ? `Review of ${shortTitle(row.material.title)}` : shortTitle(row.material.title);
  return { head, detail: row.note };
}

/**
 * A day pane's Read row: a source's chapters of one tier and activity together, or a row alone: one that names no
 * chapter, or whose note names part of its chapter.
 */
export interface ReadGroup {
  material: Material;
  tier: MaterialTier;
  activity: RefActivity;
  /** The plan's rows it stands for, in the plan's order. */
  rows: ReadRow[];
  /** The rows' minutes added up; null when none has any. */
  minutes: number | null;
  /** The first row's key. */
  key: string;
}

const words = (text: string) => text.toLowerCase().split(/[^\p{L}\p{N}]+/u).filter(Boolean);

/**
 * True when a row's note says more than its chapter's title: the sections or part of the chapter it reads. A note
 * whose every word is in the title only restates it, as the drafter shortens a heading ("Index of topics" for
 * "Index of system design topics"). Any note says more on a row without a chapter.
 */
function noteAdds(row: Pick<ReadRow, "note" | "chapter">): boolean {
  const title = new Set(words(row.chapter?.title ?? ""));
  return words(row.note ?? "").some((w) => !title.has(w));
}

/**
 * A unit's Read rows with each source's chapters of one tier and activity made one row, where the first of them stands.
 * A plan reads a source with a chapter list chapter by chapter, so an essay research split into its page headings
 * would otherwise take one row per heading. A row whose note says what part it reads stays alone, so the note shows:
 * one that names no chapter, or a chapter read only in part ("Post-Training; Sampling").
 */
export function groupReadRows(rows: ReadRow[]): ReadGroup[] {
  const groups: ReadGroup[] = [];
  const byPart = new Map<string, ReadGroup>();
  for (const row of rows) {
    const part = row.chapter && !noteAdds(row) ? `${row.material.id}|${row.tier}|${row.activity}` : null;
    const group = part ? byPart.get(part) : undefined;
    if (group) {
      group.rows.push(row);
      if (row.minutes !== null) group.minutes = (group.minutes ?? 0) + row.minutes;
      continue;
    }
    const fresh: ReadGroup = { material: row.material, tier: row.tier, activity: row.activity, rows: [row], minutes: row.minutes, key: row.key };
    groups.push(fresh);
    if (part) byPart.set(part, fresh);
  }
  return groups;
}

/** A row's chapter by its place in the source's list (1-based); null for a row without one the list holds. */
function placeOf(row: Pick<ReadRow, "material" | "chapter">): number | null {
  const chapter = row.chapter;
  const list = row.material.toc?.chapters ?? [];
  if (!chapter) return null;
  const at = list.indexOf(chapter);
  const i = at >= 0 ? at : list.findIndex((c) => c.n === chapter.n && c.title === chapter.title);
  return i >= 0 ? i + 1 : null;
}

/** One row's part: its chapter (or review of it) and its note, the note left out when it only restates the chapter's title. */
function rowPart(row: ReadRow): string | null {
  return [partLabel(row), noteAdds(row) ? row.note : null].filter(Boolean).join(" · ") || null;
}

/**
 * A group of several rows as its run and its parts: the run by the book's own numbers, or by place in a list without
 * them, as the materials column prints it; a heading without a number in a numbered book is left to its title. Each
 * part is its chapter's title and own page, when it has one.
 */
function groupPieces(group: ReadGroup): { run: string | null; parts: { title: string; href: string | null }[] } {
  const numbered = group.material.toc?.chapters.some((c) => c.n !== null) ?? false;
  const places = group.rows.flatMap((r) => (numbered && r.chapter?.n === null ? [] : (placeOf(r) ?? [])));
  const run = places.length > 0 ? `${group.activity === "review" ? "Review of ch." : "Ch."} ${chapterRuns(group.material, places)}` : null;
  const parts = group.rows.flatMap((r) => (r.chapter ? [{ title: r.chapter.title, href: r.chapter.url ?? null }] : []));
  return { run, parts };
}

/**
 * A grouped row's part, for the line under its title. One row reads as before ("Ch. 2 Understanding Foundation Models ·
 * Post-Training"); several read as their run, then each part's title: "Ch. 1–9 · Why senior loops differ; Coding rounds; …".
 */
export function groupLine(group: ReadGroup): string | null {
  if (group.rows.length === 1) return rowPart(group.rows[0]);
  const { run, parts } = groupPieces(group);
  return [run, parts.map((p) => p.title).join("; ")].filter(Boolean).join(" · ") || null;
}

/** `groupLine` on the page: each part of a group links to its own page, so a source read in parts keeps every link. */
function GroupLine({ group, link }: { group: ReadGroup; link: boolean }) {
  if (group.rows.length === 1) return <>{rowPart(group.rows[0])}</>;
  const { run, parts } = groupPieces(group);
  return (
    <>
      {run}
      {run && parts.length > 0 && " · "}
      {parts.map((p, i) => (
        <Fragment key={i}>
          {i > 0 && "; "}
          {p.href && link ? (
            <a href={p.href} target="_blank" rel="noreferrer" onClick={(e) => e.stopPropagation()} className="hover:text-accent-700 hover:underline">
              {p.title}
            </a>
          ) : (
            p.title
          )}
        </Fragment>
      ))}
    </>
  );
}

/** Where a Read row links: the chapter's own page when it has one, else the material's page. */
export function rowHref(row: Pick<ReadRow, "material" | "chapter">): string {
  return row.chapter?.url ?? row.material.url;
}

export function sumMinutes(rows: ReadRow[]): { must: number; should: number } {
  return rows.reduce((t, r) => (r.tier === "must" ? { ...t, must: t.must + (r.minutes ?? 0) } : { ...t, should: t.should + (r.minutes ?? 0) }), { must: 0, should: 0 });
}

export function TierPill({ tier }: { tier: MaterialTier }) {
  return tier === "must" ? (
    <span className="inline-flex justify-self-start rounded-full bg-accent-700 px-2 py-px text-[10.5px] font-semibold text-background">Must</span>
  ) : (
    <span className="inline-flex justify-self-start rounded-full border border-neutral-600 px-[7px] py-px text-[10.5px] font-semibold text-neutral-800">Should</span>
  );
}

/** A practice format's pill: TierPill's shape in the second accent. */
export function FormatPill({ label }: { label: string }) {
  return <span className="inline-flex justify-self-start rounded-full bg-accent-2-200 px-2 py-px text-[10.5px] font-semibold text-accent-2-800">{label}</span>;
}

const EXTERNAL = { target: "_blank", rel: "noopener noreferrer" } as const;

/**
 * What a Do row asks for: its task, or for a row that is one item of a source's list the item as "49. Group Anagrams"
 * (linked to the item's page), a small solution link, and its group as a quiet label. `link` is off inside a link.
 */
export function PracticeTask({ row, link = true }: { row: PracticeRow; link?: boolean }) {
  const item = row.item;
  if (!item) return <>{row.task}</>;
  return (
    <>
      {item.url && link ? (
        <a href={item.url} {...EXTERNAL} onClick={(e) => e.stopPropagation()} className="hover:text-accent-700 hover:underline">
          {itemLabel(item)}
        </a>
      ) : (
        itemLabel(item)
      )}
      {item.solutionUrl && link && (
        <a href={item.solutionUrl} {...EXTERNAL} onClick={(e) => e.stopPropagation()} className="ml-1.5 text-[11px] font-normal text-muted-foreground underline underline-offset-2 hover:text-accent-700">
          solution
        </a>
      )}
      {item.group && <span className="ml-1.5 text-[11px] font-normal text-muted-foreground">{item.group}</span>}
    </>
  );
}

/** The tag of a Do row with no source: From file for one the learner's plan file gave, else Generated. */
export function practiceSourceLabel(row: Pick<PracticeRow, "imported">): string {
  return row.imported ? "From file" : "Generated";
}

/** Where a Do row comes from: its source, the reading a generated recall row was made from, or a From file or Generated tag. */
export function PracticeSource({ row, link = true }: { row: PracticeRow; link?: boolean }) {
  if (!row.material) return <span>{practiceSourceLabel(row)}</span>;
  return (
    <span>
      <ItemLink material={row.material} href={row.material.url} link={link} />
      {row.generated && " · from your reading"}
    </span>
  );
}

export function ItemLink({ material: m, href, className, link = true }: { material: Material; href: string; className?: string; link?: boolean }) {
  // The row names the material short; the tooltip keeps its full title.
  if (!link || m.type === "note" || m.type === "file") return <span className={className} title={m.title}>{shortTitle(m.title)}</span>;
  return (
    <a href={href} target="_blank" rel="noreferrer" title={m.title} onClick={(e) => e.stopPropagation()} className={cn("hover:text-accent-700 hover:underline", className)}>
      {shortTitle(m.title)}
    </a>
  );
}

/**
 * A unit's budget as one line: reading and practice minutes against the budget. Without practice rows it reads
 * "3 h 11 of 6 h reading".
 */
export function budgetLine({ readingMinutes, practiceMinutes, budgetMinutes }: { readingMinutes: number; practiceMinutes: number; budgetMinutes: number }): string {
  if (practiceMinutes <= 0) return `${formatDuration(readingMinutes)} of ${formatDuration(budgetMinutes)} reading`;
  return `${formatDuration(readingMinutes)} reading · ${formatDuration(practiceMinutes)} practice · ${formatDuration(budgetMinutes)}`;
}

/**
 * How many minutes a unit runs past its budget, once past what the drafting checks accept (`budgetCeiling`); 0 within
 * it, so a unit the checks pass is not called over.
 */
export function minutesOver(totalMinutes: number, budgetMinutes: number): number {
  return totalMinutes > budgetCeiling(budgetMinutes) ? totalMinutes - budgetMinutes : 0;
}

/** Must and should minutes against the budget, as a two-part bar and one line of text, with how far it runs over. */
export function BudgetBar({ rows, practiceMinutes = 0, budgetMinutes, variant = "compact" }: { rows: ReadRow[]; practiceMinutes?: number; budgetMinutes: number; variant?: "compact" | "full" }) {
  const { must, should } = sumMinutes(rows);
  const budget = Math.max(budgetMinutes, 1);
  const line = budgetLine({ readingMinutes: must + should, practiceMinutes, budgetMinutes });
  const over = minutesOver(must + should + practiceMinutes, budgetMinutes);
  const share = (minutes: number, taken: number) => `${Math.min(100 - taken, (minutes / budget) * 100)}%`;
  const mustPct = Math.min(100, (must / budget) * 100);
  const shouldPct = Math.min(100 - mustPct, (should / budget) * 100);
  const bar = (
    <span className={cn("flex h-1.5 shrink-0 overflow-hidden rounded-full bg-neutral-300", variant === "full" ? "h-2 w-[220px] max-[640px]:w-full" : "w-40 max-[640px]:w-24")}>
      <span className="block bg-accent-700" style={{ width: `${mustPct}%` }} />
      <span className="block bg-neutral-400" style={{ width: `${shouldPct}%` }} />
      <span className="block bg-accent-2-500" style={{ width: share(practiceMinutes, mustPct + shouldPct) }} />
    </span>
  );
  if (variant === "full") {
    return (
      <div className="flex flex-wrap items-center gap-3.5 rounded-2xl bg-background px-3.5 py-3 text-[12.5px]">
        {bar}
        <span>
          <strong className="font-semibold">{formatDuration(must)}</strong> must · <strong className="font-semibold">{formatDuration(should)}</strong> should
          {practiceMinutes > 0 && (
            <>
              {" "}
              · <strong className="font-semibold">{formatDuration(practiceMinutes)}</strong> practice
            </>
          )}
        </span>
        <span className="ml-auto text-muted-foreground">
          {line}
          {over > 0 && <span className="text-accent-800"> · {formatDuration(over)} over</span>}
        </span>
      </div>
    );
  }
  return (
    <div className="flex flex-wrap items-center gap-2.5 text-xs text-muted-foreground">
      {bar}
      <span>
        {formatDuration(must)} must-read{should > 0 ? ` · ${formatDuration(should)} optional` : ""} · {line}
        {over > 0 && <span className="text-accent-800"> · {formatDuration(over)} over</span>}
      </span>
    </div>
  );
}

/**
 * Compact Read rows for a planned unit in the plan view: tier, the source, minutes, and under the source the part it
 * reads, as the Do rows beside them show their source under the task. A source's chapters are one row (`groupReadRows`),
 * and the part has a line of its own, so a long title truncating in a narrow column never hides it. `link` is off
 * inside a link.
 */
export function ReadRows({ rows, link = true }: { rows: ReadRow[]; link?: boolean }) {
  return (
    <div className="grid grid-cols-[56px_minmax(0,1fr)_60px] items-start gap-x-2.5 gap-y-1.5 text-[12.5px]">
      {groupReadRows(rows).map((g) => {
        const line = groupLine(g);
        const parts = g.rows.flatMap((r) => rowPart(r) ?? []).join("\n");
        return (
          <div key={g.key} className="contents">
            <TierPill tier={g.tier} />
            <span className="flex min-w-0 flex-col">
              <span className="truncate">
                <ItemLink material={g.material} href={g.rows.length === 1 ? rowHref(g.rows[0]) : g.material.url} className="font-semibold" link={link} />
              </span>
              {line && (
                <span className="truncate text-[11.5px] text-muted-foreground" title={g.activity === "review" ? `${REVIEW_HINT}\n${parts}` : parts}>
                  <GroupLine group={g} link={link} />
                </span>
              )}
            </span>
            <span className="justify-self-end text-neutral-800">{g.minutes !== null ? `${g.minutes} min` : "—"}</span>
          </div>
        );
      })}
    </div>
  );
}

/** Compact Do rows for a planned unit in the plan view: format, task, minutes, and under it the done line and source. `link` is off inside a link. */
export function DoRows({ rows, link = true }: { rows: PracticeRow[]; link?: boolean }) {
  return (
    <div className="grid grid-cols-[56px_minmax(0,1fr)_60px] items-start gap-x-2.5 gap-y-1.5 text-[12.5px]">
      {rows.map((r) => (
        <div key={r.key} className="contents">
          <FormatPill label={r.label} />
          <span className="flex min-w-0 flex-col">
            <span className="truncate font-semibold" title={r.item ? itemLabel(r.item) : r.task}>
              <PracticeTask row={r} link={link} />
            </span>
            <span className="truncate text-[11.5px] text-muted-foreground" title={r.done || undefined}>
              <PracticeSource row={r} link={link} />
              {r.done && ` · ${r.done}`}
            </span>
          </span>
          <span className="justify-self-end text-neutral-800">{r.minutes} min</span>
        </div>
      ))}
    </div>
  );
}

/** The leaf page's Read table: Tier | Item | Min | Note, then a Do section for the unit's practice, with a budget footer. */
export function ReadTable({ rows, practice = [], budgetMinutes }: { rows: ReadRow[]; practice?: PracticeRow[]; budgetMinutes: number }) {
  return (
    <section aria-labelledby="read-h" className="flex flex-col gap-3 rounded-[28px] bg-secondary px-[22px] py-5">
      <div className="flex items-center gap-2.5">
        <h2 id="read-h" className="m-0 font-heading text-lg font-normal">
          {rows.length > 0 ? "Read" : "Do"}
        </h2>
        <span className="ml-auto text-[12.5px] text-muted-foreground">From the plan&apos;s materials list</span>
      </div>
      <div className="overflow-x-auto">
        <table className="w-full min-w-[480px] border-collapse text-[13px]">
          <thead>
            <tr className="text-left text-[11px] tracking-wide text-muted-foreground uppercase">
              <th scope="col" className="w-[72px] pt-1.5 pr-2 pb-2 font-medium">
                Tier
              </th>
              <th scope="col" className="px-2 pt-1.5 pb-2 font-medium">
                Item
              </th>
              <th scope="col" className="w-14 px-2 pt-1.5 pb-2 text-right font-medium">
                Min
              </th>
              <th scope="col" className="w-[38%] pt-1.5 pb-2 pl-3 font-medium">
                Note
              </th>
            </tr>
          </thead>
          <tbody>
            {rows.map((r) => (
              <tr key={r.key} className="border-t border-foreground/10 align-top">
                <td className="py-3 pr-2">
                  <TierPill tier={r.tier} />
                </td>
                <td className="px-2 py-3">
                  <div className="flex flex-col gap-0.5">
                    <span>
                      <ItemLink material={r.material} href={rowHref(r)} className="font-semibold" />
                      {r.material.backbone && (
                        <span className="ml-1.5 inline-flex rounded-full bg-accent-2-800 px-[7px] py-px align-[1px] text-[10px] font-semibold text-accent-2-100">BACKBONE</span>
                      )}
                    </span>
                    <span className="text-xs text-muted-foreground" title={r.activity === "review" ? REVIEW_HINT : undefined}>
                      {[partLabel(r), r.material.author, r.material.kind, r.material.year].filter(Boolean).join(" · ")}
                    </span>
                  </div>
                </td>
                <td className="px-2 py-3 text-right font-semibold">{r.minutes ?? "—"}</td>
                <td className="py-3 pl-3 leading-normal text-neutral-800">{r.note ?? ""}</td>
              </tr>
            ))}
            {rows.length > 0 && practice.length > 0 && (
              <tr className="border-t border-foreground/10">
                <th scope="colgroup" colSpan={4} className="pt-4 pb-1 text-left font-heading text-[15px] font-normal">
                  Do
                </th>
              </tr>
            )}
            {practice.map((r) => (
              <tr key={r.key} className="border-t border-foreground/10 align-top">
                <td className="py-3 pr-2">
                  <FormatPill label={r.label} />
                </td>
                <td className="px-2 py-3">
                  <div className="flex flex-col gap-0.5">
                    <span className="font-semibold">
                      <PracticeTask row={r} />
                    </span>
                    <span className="text-xs text-muted-foreground">
                      <PracticeSource row={r} />
                      {r.done && ` · ${r.done}`}
                    </span>
                  </div>
                </td>
                <td className="px-2 py-3 text-right font-semibold">{r.minutes}</td>
                <td className="py-3 pl-3" />
              </tr>
            ))}
          </tbody>
        </table>
      </div>
      <BudgetBar rows={rows} practiceMinutes={sumPracticeMinutes(practice)} budgetMinutes={budgetMinutes} variant="full" />
    </section>
  );
}
