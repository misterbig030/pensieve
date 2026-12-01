import { learnerKind } from "@/lib/ai/research/verify";
import { budgetFor, cloneTree, daysInWeekOf, fullLabelOf, parentOf, walk, weeksOf, type Granularity, type PlanNode } from "@/lib/planTree";
import {
  PRACTICE_FORMATS,
  PRACTICE_REGISTRY,
  blockMinutes,
  formatRuns,
  isBlockFormat,
  itemMinutes,
  itemPositions,
  numberRuns,
  shareOut,
  weekBudgets,
  type PracticeFormat,
  type PracticePick,
} from "@/lib/practice";
import { SPLIT_FROM_FILE, activePicks, dayMinutes, formatDayTime, isAllReading, readingShareOf, type PlanSplit } from "@/lib/studyTime";
import {
  normalizeCoverRef,
  normalizeMaterialRef,
  type CoverRef,
  type CoverRefDraft,
  type Material,
  type MaterialRef,
  type MaterialRefDraft,
  type PracticeCover,
  type PracticeCoverDraft,
  type PracticeRef,
  type PracticeRefDraft,
  type PracticeItem,
  clip,
  hostOf,
  shortId,
  type RefActivity,
  chapterAt,
  type ChapterList,
  type MaterialKind,
  tooFineToList,
} from "@/lib/schemas/material";
import type { UnitTime } from "@/lib/schemas/plan";
import type { SourceInput } from "@/lib/schemas/source";
import { shortTitle } from "@/lib/shortTitle";

/**
 * Prompts always call materials `M1…Mn` in list order, whatever their real ids are (short ids while drafting, uuids
 * once saved), so the model never has to echo a uuid. A book with a chapter list also gets one alias per chapter,
 * `M1.3` for the third chapter in its list; a practice source with an item list gets one per item, `M4.12`, or `M4.i12`
 * when the source also has chapters (so `M4.3` is never both). These map between the two.
 */
export interface ResolvedAlias {
  id: string;
  /** 1-based position in the material's chapter list; null for the whole resource. */
  chapter: number | null;
  /** 1-based position in a practice source's item list; set only by an item alias (`M4.12`, `M4.i12`), absent otherwise. */
  item?: number;
}

export interface MaterialAliases {
  /** `M1`, `M1.3` for a chapter (a number), `M4.12` for an item (`{ item: 12 }`), `M4.i12` for an item of a source that also has chapters. */
  alias(id: string, part?: number | null | { item: number }): string | undefined;
  resolve(alias: string): ResolvedAlias | undefined;
  /** How many chapters the material's list has; 0 without a list. */
  chapters(id: string): number;
  /** How many items the practice source's list has; 0 without a list. */
  items(id: string): number;
  /** The format a practice source serves; null for a material that is reading only. */
  practice(id: string): PracticeFormat | null;
  /** The item at a 1-based position of a practice source's list. */
  item(id: string, position: number): PracticeItem | undefined;
  /** Whether some material on the list is a practice source of `format`. */
  hasSource(format: PracticeFormat): boolean;
}

const ALIAS_RE = /^\[?\s*(m\d+)(?:\.(i)?(\d+))?\s*\]?$/i;

export function aliasMaterials(materials: Pick<Material, "id" | "toc" | "practice">[]): MaterialAliases {
  const toAlias = new Map<string, string>();
  const fromAlias = new Map<string, string>();
  const counts = new Map<string, number>();
  const itemCounts = new Map<string, number>();
  const lists = new Map<string, PracticeItem[]>();
  const formats = new Map<string, PracticeFormat>();
  materials.forEach((m, i) => {
    const alias = `M${i + 1}`;
    toAlias.set(m.id, alias);
    fromAlias.set(alias.toLowerCase(), m.id);
    counts.set(m.id, m.toc?.chapters.length ?? 0);
    itemCounts.set(m.id, m.practice?.list?.items.length ?? 0);
    if (m.practice?.list) lists.set(m.id, m.practice.list.items);
    if (m.practice) formats.set(m.id, m.practice.format);
  });
  return {
    alias: (id, part) => {
      const base = toAlias.get(id);
      if (base === undefined) return undefined;
      const item = typeof part === "object" && part !== null;
      const n = item ? part.item : part;
      if (!item && !n) return base;
      // A source with chapters has `M4.3` for its third chapter, so its items take an i.
      return item && (counts.get(id) ?? 0) > 0 ? `${base}.i${n}` : `${base}.${n}`;
    },
    resolve: (alias) => {
      const m = alias.match(ALIAS_RE);
      if (!m) return undefined;
      const id = fromAlias.get(m[1].toLowerCase());
      if (!id) return undefined;
      if (m[3] === undefined) return { id, chapter: null };
      // A suffix names a chapter of a book with a chapter list, or an item of a practice source with an item list. With
      // both lists, a bare number is a chapter and an item needs the i; with an item list only, either form is an item.
      const n = Number(m[3]);
      const chapters = counts.get(id) ?? 0;
      if (m[2] === undefined && chapters > 0) return n >= 1 && n <= chapters ? { id, chapter: n } : undefined;
      if (n >= 1 && n <= (itemCounts.get(id) ?? 0)) return { id, chapter: null, item: n };
      return undefined;
    },
    chapters: (id) => counts.get(id) ?? 0,
    items: (id) => itemCounts.get(id) ?? 0,
    practice: (id) => formats.get(id) ?? null,
    item: (id, position) => lists.get(id)?.[position - 1],
    hasSource: (format) => [...formats.values()].includes(format),
  };
}

/** One key per resource: `uuid#3` for a chapter, `uuid#0` for the whole. */
export function refKey(ref: { id: string; chapter?: number | null }): string {
  return `${ref.id}#${ref.chapter ?? 0}`;
}

/** "M1.1–M1.3, M2, M1.4": runs of consecutive chapters of one material collapse. */
export function formatAliases(refs: ResolvedAlias[], aliases: MaterialAliases): string {
  const runs: { id: string; first: number | null; last: number | null }[] = [];
  for (const ref of refs) {
    const prev = runs[runs.length - 1];
    if (prev && prev.id === ref.id && prev.last !== null && ref.chapter === prev.last + 1) prev.last = ref.chapter;
    else runs.push({ id: ref.id, first: ref.chapter, last: ref.chapter });
  }
  return runs
    .map((r) => {
      const first = aliases.alias(r.id, r.first);
      if (first === undefined) return null;
      return r.first !== null && r.last !== null && r.last > r.first ? `${first}–${aliases.alias(r.id, r.last)}` : first;
    })
    .filter((s): s is string => s !== null)
    .join(", ");
}

/** An id as the model sees it in prose, or a run of one resource's chapters or items ("M9.1–M9.10", "M4.3 to M4.6"). */
const ALIAS_IN_TEXT = /\bM(\d+)(?:\.(i?)(\d+))?(?:\s*(?:[-–—]|to)\s*M\1\.(i?)(\d+))?\b/g;

type NamedMaterial = Pick<Material, "id" | "title" | "toc" | "practice">;

/**
 * Text the learner reads with the list's ids put in words. The model sees its materials as `M3` and `M3.4` and copies
 * them into notes and summaries ("parts M9.1–M9.10"). A resource reads as its short title, a chapter as "ch. 4" by the
 * work's own number, an item as its title and a run of items as "items 1–4"; a chapter or item of `own` (the row's own
 * resource) leaves the resource's name out. Anything that is not an id on the list stays as written.
 */
export function plainAliases(text: string, materials: NamedMaterial[], aliases: MaterialAliases, own?: string | null): string {
  return text.replace(ALIAS_IN_TEXT, (match, base: string, i1: string | undefined, n1: string | undefined, i2: string | undefined, n2: string | undefined) => {
    const first = aliases.resolve(`M${base}${n1 ? `.${i1 ?? ""}${n1}` : ""}`);
    const m = first && materials.find((x) => x.id === first.id);
    if (!first || !m) return match;
    const name = shortTitle(m.title);
    if (!n1) return name;
    const last = n2 ? aliases.resolve(`M${base}.${i2 ?? ""}${n2}`) : first;
    if (!last || (first.item === undefined) !== (last.item === undefined)) return match;
    const mine = first.id === own;
    if (first.item !== undefined) {
      if (last.item === first.item) {
        const title = aliases.item(first.id, first.item)?.title ?? `item ${first.item}`;
        return mine ? title : `${title} (${name})`;
      }
      return `${mine ? "" : `${name} `}items ${first.item}–${last.item}`;
    }
    const number = (c: number) => m.toc?.chapters[c - 1]?.n ?? c;
    const chapters = last.chapter === first.chapter ? `ch. ${number(first.chapter!)}` : `ch. ${number(first.chapter!)}–${number(last.chapter!)}`;
    return mine ? chapters : `${name} ${chapters}`;
  });
}

/** Puts the list's ids in words in everything a unit shows the learner (see `plainAliases`); returns how many fields changed. */
export function plainUnitText(node: PlanNode, materials: NamedMaterial[], aliases: MaterialAliases): number {
  let changed = 0;
  const plain = (text: string, own?: string | null): string => {
    const out = plainAliases(text, materials, aliases, own);
    if (out !== text) changed++;
    return out;
  };
  node.title = plain(node.title);
  node.summary = plain(node.summary);
  for (const r of [...(node.covers ?? []), ...(node.materials ?? [])]) if (r.note) r.note = plain(r.note, r.id);
  for (const r of node.practice ?? []) {
    r.task = plain(r.task, r.id);
    r.done = plain(r.done, r.id);
  }
  for (const r of node.practiceCovers ?? []) {
    if (r.note) r.note = plain(r.note, r.id);
    if (r.task) r.task = plain(r.task, r.id);
  }
  return changed;
}

/** Resolves what the model wrote to real ids and chapters. Unknown ids are dropped and returned so the caller can report them. */
export function resolveMaterialRefs(
  refs: MaterialRefDraft[] | undefined,
  aliases: MaterialAliases,
): { refs: MaterialRef[]; unknown: string[] } {
  const out: MaterialRef[] = [];
  const unknown: string[] = [];
  const seen = new Set<string>();
  for (const draft of refs ?? []) {
    const resolved = aliases.resolve(draft.id);
    // An item alias names a practice row's item, never a reading.
    if (!resolved || resolved.item !== undefined) {
      unknown.push(draft.id);
      continue;
    }
    if (seen.has(refKey(resolved))) continue;
    seen.add(refKey(resolved));
    out.push({ ...normalizeMaterialRef(draft), ...resolved });
  }
  return { refs: out, unknown };
}

export function resolveCoverRefs(refs: CoverRefDraft[] | undefined, aliases: MaterialAliases): { refs: CoverRef[]; unknown: string[] } {
  const out: CoverRef[] = [];
  const unknown: string[] = [];
  const seen = new Set<string>();
  for (const draft of refs ?? []) {
    const resolved = aliases.resolve(draft.id);
    // An item alias names a practice row's item, never a reading.
    if (!resolved || resolved.item !== undefined) {
      unknown.push(draft.id);
      continue;
    }
    if (seen.has(refKey(resolved))) continue;
    seen.add(refKey(resolved));
    out.push({ ...normalizeCoverRef(draft), ...resolved });
  }
  return { refs: out, unknown };
}

/** The registry format a written name is, picked or not. */
function knownFormat(format: string): PracticeFormat | null {
  const f = format.trim().toLowerCase();
  return (PRACTICE_FORMATS as readonly string[]).includes(f) ? (f as PracticeFormat) : null;
}

/** The format the model wrote, if it is one the split picked. */
function pickedFormat(format: string, split: PlanSplit | null | undefined): PracticeFormat | null {
  const f = knownFormat(format);
  if (!f) return null;
  return activePicks(split).some((p) => p.format === f) ? (f as PracticeFormat) : null;
}

/** "Problems "Arrays 1–6"": a refused row as the facts name it; an item row adds its alias, 'Problems M2.4 "Group Anagrams"'. */
function rowName(format: string, task: string, item?: string): string {
  const f = format.trim().toLowerCase();
  const label = (PRACTICE_FORMATS as readonly string[]).includes(f) ? PRACTICE_REGISTRY[f as PracticeFormat].label : format.trim();
  const t = task.trim();
  return `${label}${item ? ` ${item}` : ""} "${t.length > 60 ? `${t.slice(0, 59)}…` : t}"`;
}

/** One item's alias; a source the aliases do not know is named by its own id, as everywhere else. */
function itemName(aliases: MaterialAliases, id: string, position: number): string {
  return aliases.alias(id, { item: position }) ?? `${id}.${position}`;
}

/** "M2.4", "M2.15–M2.16, M2.20", "M2.i4" on a source with chapters: positions of one list under its alias. */
export function itemAliases(aliases: MaterialAliases, id: string, positions: Iterable<number>): string {
  return numberRuns(positions)
    .map(([a, b]) => (a === b ? itemName(aliases, id, a) : `${itemName(aliases, id, a)}–${itemName(aliases, id, b)}`))
    .join(", ");
}

/** "M2 items 1–9", "M2.7" for a run of one: a reservation's run as prompts and facts name it. */
export function itemRun(aliases: MaterialAliases, id: string, from: number, to: number): string {
  return from === to ? itemName(aliases, id, from) : `${aliases.alias(id) ?? id} items ${from}–${to}`;
}

export interface ResolvePracticeOptions {
  /**
   * Keep a row or reservation of a listed source that names no item rather than refusing it as unknown. Revision asks
   * for it, then keeps only the ones its unit already had (a plan saved before item lists); the whole-tree checks
   * report those as facts.
   */
  keepUnitemized?: boolean;
  /**
   * A listed source's runs are sized in code afterwards (`sizeItemRuns`, a level being drafted): its reservation keeps
   * no run, and any run the model wrote, past the list or not, is ignored.
   */
  sized?: boolean;
}

/**
 * Resolves the model's practice rows. A row of a format the split did not pick is refused. A row naming a practice
 * source of its own format keeps it; one whose source serves another format is refused. A row with no id is one the
 * model wrote (`generated`), refused when its format is never written. Recall written from reading must name a
 * resource the unit itself reads (`reads`, its Read table's ids), whatever that resource's practice role, so a recall
 * row with no id, or citing other reading, is refused. An id not in the list is unknown; a reading id on any other
 * format is refused, since it is no practice source. A row of a source with an item list names one item (`M4.12`): it
 * keeps that position and takes the item's minutes; one naming the source without an item is unknown, as an item past
 * the list is. A draft marked `imported` (set in code from the learner's plan file) skips the picks and the
 * never-written rule: any registry format, with or without a source, is kept and carries `imported`. On a split made
 * from the file, a sourceless row of a never-written pick no source serves ("other") is kept too (`writtenOnFilePlan`),
 * but as one the model wrote: only `markImported` says a row is the learner's.
 */
export function resolvePracticeRefs(
  drafts: PracticeRefDraft[] | undefined,
  aliases: MaterialAliases,
  split: PlanSplit | null | undefined,
  reads: readonly string[] = [],
  options: ResolvePracticeOptions = {},
): { refs: PracticeRef[]; unknown: string[]; refused: string[] } {
  const refs: PracticeRef[] = [];
  const unknown: string[] = [];
  const refused: string[] = [];
  for (const draft of drafts ?? []) {
    const name = rowName(draft.format, draft.task);
    // An imported row is the learner's own: any format the registry knows, picked or not.
    const format = draft.imported ? knownFormat(draft.format) : pickedFormat(draft.format, split);
    if (!format) {
      refused.push(`${name}: not one of the plan's picks`);
      continue;
    }
    const alias = draft.id?.trim();
    const resolved = alias ? aliases.resolve(alias) : undefined;
    const spec = PRACTICE_REGISTRY[format];
    const serves = resolved ? aliases.practice(resolved.id) : null;
    // A listed source's item, when the row is that source's own practice.
    const item = resolved && serves === format && resolved.item !== undefined ? aliases.item(resolved.id, resolved.item) : undefined;
    const task = clip(draft.task, 300) ?? (item ? clip(item.title, 300) : null);
    if (!task) {
      refused.push(`${name}: no task`);
      continue;
    }
    if (alias && !resolved) {
      unknown.push(alias);
      continue;
    }
    // Being on the unit's Read list is what makes a resource reading, so recall may be written from it whatever else it serves.
    const fromReading = format === "recall" && serves !== format && resolved !== undefined && reads.includes(resolved.id);
    if (serves !== null && serves !== format && !fromReading) {
      refused.push(`${name}: ${alias} serves ${PRACTICE_REGISTRY[serves].label}, not ${spec.label}`);
      continue;
    }
    const generated = serves !== format;
    // An imported row is never refused as written or unsourced: its task is the learner's.
    if (generated && !draft.imported && !writtenOnFilePlan(format, split, aliases)) {
      const why =
        format === "recall"
          ? resolved && reads.includes(resolved.id)
            ? null
            : "not written from this unit's reading"
          : resolved
            ? `${alias} is not a practice source`
            : spec.generated === "never"
              ? "no source, and this format is never written"
              : null;
      if (why) {
        refused.push(`${name}: ${why}`);
        continue;
      }
    }
    // A listed source is done item by item: the source alone names no part of it.
    if (!generated && resolved && aliases.items(resolved.id) > 0 && !item && !options.keepUnitemized) {
      unknown.push(alias!);
      continue;
    }
    const minutes = item ? itemMinutes(format, item) : Number.isFinite(draft.minutes) ? Math.max(1, Math.min(600, Math.round(draft.minutes))) : 1;
    const position = item ? { itemFrom: resolved!.item!, itemTo: resolved!.item! } : {};
    refs.push({ format, id: resolved?.id ?? null, task, done: clip(draft.done, 300) ?? spec.doneWhen, minutes, generated, ...position, ...(draft.imported ? { imported: true } : {}) });
  }
  return { refs, unknown, refused };
}

/**
 * Whether a model may write a sourceless row of `format` on this plan though the registry says the format is never
 * written: on a split made from the learner's plan file, a pick no material serves ("other", or a file's unsourced
 * problems) has only the file's tasks, so a row the model adds or rewords there is kept, as one it wrote. A pick a
 * source serves keeps its rows to that source; every plan not imported keeps the registry's rule.
 */
export function writtenOnFilePlan(format: PracticeFormat, split: PlanSplit | null | undefined, aliases: Pick<MaterialAliases, "hasSource">): boolean {
  return isSplitFromFile(split) && PRACTICE_REGISTRY[format].generated === "never" && !aliases.hasSource(format);
}

/**
 * Resolves a heading's practice reservations. One whose format is not a pick, or whose material is no practice source
 * of that format, is dropped into `unknown`. A source with an item list is reserved by a run of positions (`from`–`to`,
 * turned round when reversed, or an item alias for a run of one); a run past the list, or none, is unknown too, unless
 * the runs are `sized` in code. A source without a list keeps its note and no positions.
 */
export function resolvePracticeCovers(
  drafts: PracticeCoverDraft[] | undefined,
  aliases: MaterialAliases,
  split: PlanSplit | null | undefined,
  options: ResolvePracticeOptions = {},
): { refs: PracticeCover[]; unknown: string[] } {
  const refs: PracticeCover[] = [];
  const unknown: string[] = [];
  for (const draft of drafts ?? []) {
    const resolved = aliases.resolve(draft.id);
    const format = pickedFormat(draft.format, split);
    if (!resolved || !format || aliases.practice(resolved.id) !== format) {
      unknown.push(draft.id);
      continue;
    }
    const cover: PracticeCover = { format, id: resolved.id, note: clip(draft.note, 300) };
    const size = aliases.items(resolved.id);
    if (size > 0 && options.sized) {
      refs.push(cover);
      continue;
    }
    if (size > 0) {
      const given = [draft.from, draft.to].filter((n): n is number => Number.isFinite(n)).map(Math.round);
      if (given.length === 0 && resolved.item !== undefined) given.push(resolved.item);
      if (given.length === 0) {
        if (options.keepUnitemized) refs.push(cover);
        else unknown.push(draft.id);
        continue;
      }
      const [from, to] = [Math.min(...given), Math.max(...given)];
      if (from < 1 || to > size) {
        unknown.push(`${itemName(aliases, resolved.id, from)}–${itemName(aliases, resolved.id, to)}`);
        continue;
      }
      cover.itemFrom = from;
      cover.itemTo = to;
    }
    refs.push(cover);
  }
  return { refs, unknown };
}

/**
 * How many of `minutes` (items in list order) each unit takes, in unit order, so each unit's minutes follow its
 * `weights` share: an item goes to the unit whose cumulative share its middle falls in, so a unit's run is within one
 * item's minutes of its share and rounding never drifts. A unit never gets none while items remain for it: each takes
 * at least one, and when there are fewer items than units the later ones get none. Weights that sum to nothing share
 * equally.
 */
export function shareRuns(minutes: readonly number[], weights: readonly number[]): number[] {
  const counts = weights.map(() => 0);
  const k = weights.length;
  if (k === 0) return counts;
  const shares = weights.reduce((sum, w) => sum + w, 0) > 0 ? weights : weights.map(() => 1);
  const whole = shares.reduce((sum, w) => sum + w, 0);
  const total = minutes.reduce((sum, m) => sum + m, 0);
  let acc = 0;
  const cuts = shares.map((w) => (total * (acc += w)) / whole);
  let unit = 0;
  let before = 0;
  minutes.forEach((m, i) => {
    // Move on once this unit has an item and the item's middle is past its cut, or the later units need every item left.
    while (unit < k - 1 && counts[unit] > 0 && (before + m / 2 > cuts[unit] || minutes.length - i <= k - 1 - unit)) unit += 1;
    counts[unit] += 1;
    before += m;
  });
  return counts;
}

export interface SizeItemRunsInput {
  root: PlanNode;
  /** The heading units this level placed, in order, already in `root`. */
  nodes: PlanNode[];
  materials: Pick<Material, "id" | "practice" | "minutes">[];
  split?: PlanSplit | null;
  hoursPerWeek?: number;
  daysPerWeek: number;
}

/**
 * Sizes the runs of each listed practice source on a level of headings this call drafted. The model only chose which
 * units take a source (any run it wrote is ignored); code gives each of them a contiguous run, in unit order, over the
 * source's available items: the parent's reserved run (the whole list at the top, or under a parent that reserved it
 * without one), less the items units outside this level hold or did. Runs follow each unit's time for that format
 * (`unitBudgets`: what the outline gave it, else its share of the weeks), cut by `shareRuns`; a unit whose share crosses an item held elsewhere gets one
 * reservation per stretch. When the model chose no unit for a source that is the level's own (the top level's, or the
 * parent's reservation) and the level has the format's time, every unit with time takes it. A source the checks will
 * refuse here (the parent reserved others of its format, or a heading elsewhere holds it) is left to them. Changes
 * `nodes` in place and returns the facts.
 */
export function sizeItemRuns(input: SizeItemRunsInput): string[] {
  const facts: string[] = [];
  if (input.nodes.length === 0) return facts;
  const aliases = aliasMaterials(input.materials);
  const label = (n: PlanNode) => fullLabelOf(input.root, n);
  const parent = parentOf(input.root, input.nodes[0].id);
  const parentNode = parent && parent.id !== input.root.id ? parent : null;
  // The units outside this level: everything but the root, the parent's line, and what sits under the parent.
  const below = new Set<string>();
  for (const n of [...(parentNode?.children ?? []), ...input.nodes]) walk(n, (d) => void below.add(d.id));
  const skip = new Set<string>([input.root.id, ...below]);
  for (let p = parent; p; p = parentOf(input.root, p.id)) skip.add(p.id);
  const others: PlanNode[] = [];
  walk(input.root, (n) => {
    if (!skip.has(n.id)) others.push(n);
  });
  const reservedOutside = (theirs: (c: PracticeCover) => boolean) => {
    let found = false;
    walk(input.root, (n) => {
      if (!below.has(n.id) && !n.manualSplit && (n.practiceCovers ?? []).some(theirs)) found = true;
    });
    return found;
  };
  const weight = (n: PlanNode, format: PracticeFormat) => unitBudgets(input.root, n, input).practice[format] ?? 0;

  for (const { pick, sources } of pickSources(input.split, input.materials)) {
    const format = pick.format;
    const name = PRACTICE_REGISTRY[format].label;
    for (const id of sources.filter((s) => aliases.items(s) > 0)) {
      const theirs = (c: PracticeCover) => c.format === format && c.id === id;
      const parentCovers = (parentNode?.practiceCovers ?? []).filter(theirs);
      // As the checks hold it: under a parent that reserved none of this source, a source of its format reserved there
      // or this source reserved by any heading outside this level is refused, so it is theirs to report.
      if (parentNode && parentCovers.length === 0 && ((parentNode.practiceCovers ?? []).some((c) => c.format === format) || reservedOutside(theirs))) continue;
      const whole = Array.from({ length: aliases.items(id) }, (_, i) => i + 1);
      const reserved = parentCovers.length === 0 || parentCovers.some((c) => itemPositions(c).length === 0) ? whole : [...new Set(parentCovers.flatMap(itemPositions))].sort((a, b) => a - b);
      const taken = new Set<number>();
      for (const n of others) {
        for (const r of n.practice ?? []) if (r.id === id && r.itemFrom) taken.add(r.itemFrom);
        for (const c of n.practiceCovers ?? []) if (c.id === id) for (const p of itemPositions(c)) taken.add(p);
      }
      const available = reserved.filter((n) => !taken.has(n));
      let chosen = input.nodes.filter((n) => (n.practiceCovers ?? []).some(theirs));
      if (chosen.length === 0) {
        // Only a source that is the level's own (the top level's, or the parent's reservation) is chosen for the model.
        const withTime = input.nodes.filter((n) => weight(n, format) > 0);
        if ((parentNode && parentCovers.length === 0) || available.length === 0 || withTime.length === 0) continue;
        chosen = withTime;
        facts.push(`no unit chose ${aliases.alias(id)} for ${name}: it is shared out over every unit with ${name} time`);
      }
      // A unit the outline gave no minutes of this format gets no run, whatever the model wrote for it; the fact says so.
      const untimed = chosen.filter((n) => unitBudgets(input.root, n, input).stated && weight(n, format) === 0);
      if (untimed.length > 0) facts.push(`dropped ${aliases.alias(id)} from ${untimed.map(label).join(", ")}: no ${name} time`);
      for (const n of untimed) {
        const rest = (n.practiceCovers ?? []).filter((c) => !theirs(c));
        if (rest.length > 0) n.practiceCovers = rest;
        else delete n.practiceCovers;
      }
      chosen = chosen.filter((n) => !untimed.includes(n));
      if (chosen.length === 0) continue;
      const counts = shareRuns(
        available.map((n) => itemMinutes(format, aliases.item(id, n)!)),
        chosen.map((n) => weight(n, format)),
      );
      let next = 0;
      const empty: PlanNode[] = [];
      chosen.forEach((node, j) => {
        const run = available.slice(next, next + counts[j]);
        next += counts[j];
        const covers = node.practiceCovers ?? [];
        const note = covers.find(theirs)?.note ?? null;
        const runs: PracticeCover[] = numberRuns(run).map(([itemFrom, itemTo]) => ({ format, id, note, itemFrom, itemTo }));
        const at = covers.findIndex(theirs);
        const rest = covers.filter((c) => !theirs(c));
        const placed = at < 0 ? [...rest, ...runs] : [...rest.slice(0, at), ...runs, ...rest.slice(at)];
        if (placed.length > 0) node.practiceCovers = placed;
        else delete node.practiceCovers;
        if (run.length === 0) empty.push(node);
      });
      if (empty.length > 0) facts.push(`${aliases.alias(id)} has ${available.length} items for ${chosen.length} units: ${empty.map(label).join(", ")} get none`);
    }
  }
  return facts;
}

/** One picked format as the drafter sees it: the practice sources in the list that serve it, in list order. */
export interface PickSources {
  pick: PracticePick;
  sources: string[];
  /**
   * False when nothing can be assigned: no source, and the format is never written, or is written only from reading and
   * the list has none. Its time goes to reading.
   */
  assignable: boolean;
}

/** A source that is practice and nothing to read: it has a practice role and no reading time. */
export function isPracticeOnly(m: Pick<Material, "minutes" | "practice">): boolean {
  return !m.minutes && !!m.practice;
}

/**
 * Whether the split was made from the learner's plan file (an imported plan): its picks are the file's own formats. The
 * picks say so too, and keep saying it once the learner moves the share (which makes the split's reason theirs), as
 * `splitPercents` reads them.
 */
export function isSplitFromFile(split: PlanSplit | null | undefined): boolean {
  return split?.reason === SPLIT_FROM_FILE || (split?.formats ?? []).some((p) => p.reason === SPLIT_FROM_FILE);
}

/**
 * The split's picks with their sources. Empty when the plan is all reading. A pick the plan reserves an imported row of
 * (`covers`) is assignable though it has no source and is never written: the rows are the learner's own. So is every
 * pick of a split made from the learner's plan file (`isSplitFromFile`): its rows are the file's tasks.
 */
export function pickSources(
  split: PlanSplit | null | undefined,
  materials: Pick<Material, "id" | "practice" | "minutes">[],
  covers: readonly Pick<PracticeCover, "format" | "imported">[] = [],
): PickSources[] {
  // A source that also serves as practice is still reading, so recall can be written from it.
  const hasReading = materials.some((m) => !isPracticeOnly(m));
  const fromFile = isSplitFromFile(split);
  const picks = activePicks(split).map((pick) => {
    const sources = materials.filter((m) => m.practice?.format === pick.format).map((m) => m.id);
    const rule = PRACTICE_REGISTRY[pick.format].generated;
    const writable = rule !== "never" && (rule !== "from-reading" || hasReading);
    const imported = fromFile || covers.some((c) => c.format === pick.format && c.imported === true);
    return { pick, sources, assignable: sources.length > 0 || writable || imported };
  });
  // A format the plan holds imported rows of is assignable though the split never picked it ("other", an unpicked problem-set).
  const picked = new Set(picks.map((p) => p.pick.format));
  const extra = PRACTICE_FORMATS.filter((f) => !picked.has(f) && covers.some((c) => c.format === f && c.imported === true)).map((format) => ({
    pick: { format, share: 0, focus: "the tasks in the learner's plan file", reason: "" },
    sources: [],
    assignable: true,
  }));
  return [...picks, ...extra];
}

/** The imported reservations a unit holds: the learner's own rows, kept whole through every rule that shares its time. */
export function importedCovers(node: PlanNode | null | undefined): PracticeCover[] {
  return (node?.practiceCovers ?? []).filter((c) => c.imported === true);
}

/** How many leading characters of an imported task a reworded copy must keep to still be that row. */
const IMPORTED_PREFIX = 24;

type ImportedLike = { format: string; task?: string | null; id?: string | null; itemFrom?: number | null; itemTo?: number | null };

/**
 * The one imported row in `imported` that `row` is, or undefined. Same format, and a task (case and outer spaces aside)
 * that is the imported row's word for word; else, of the rows whose first 24 characters it starts with, the only one, or
 * the only one whose whole task it starts with. Rows the file wrote alike ("LeetCode, Backtracking + Tries (8) · …")
 * share their first 24 characters, so a prefix alone names none of them. Copies of one row in `imported` count once. A
 * blank task matches nothing.
 */
export function importedMatch<R extends ImportedLike>(row: { format: string; task?: string | null }, imported: readonly R[]): R | undefined {
  const norm = (s: string | null | undefined) => (s ?? "").trim().toLowerCase();
  const task = norm(row.task);
  if (!task) return undefined;
  const same = imported.filter((r) => r.format === norm(row.format) && norm(r.task));
  const only = (rows: R[]): R | undefined => {
    const key = (r: R) => [norm(r.task), r.id ?? "", r.itemFrom ?? "", r.itemTo ?? ""].join("\u0000");
    return rows.length > 0 && rows.every((r) => key(r) === key(rows[0])) ? rows[0] : undefined;
  };
  const exact = same.filter((r) => norm(r.task) === task);
  if (exact.length > 0) return only(exact);
  const prefixed = same.filter((r) => task.startsWith(norm(r.task).slice(0, IMPORTED_PREFIX)));
  return only(prefixed) ?? only(prefixed.filter((r) => task.startsWith(norm(r.task))));
}

/**
 * The model's drafted rows never say which came from the learner's plan file. A draft that is one imported row in
 * `known` (`importedMatch`) is that row: it is marked `imported` so the rules that refuse an unpicked or never-written
 * format let it through. A draft written without an id that copies a sourced row takes the row's id from `aliases` (the
 * item's own, for a row of one listed item), so it is that row and not a sourceless copy beside it. Any other draft,
 * one that could be several of the learner's rows included, is judged as usual.
 */
export function markImported<T extends { format: string; task: string; id?: string | null }>(
  drafts: T[] | undefined,
  known: readonly { format: string; task?: string; imported?: boolean; id?: string | null; itemFrom?: number | null; itemTo?: number | null }[] | undefined,
  aliases?: MaterialAliases,
): (T & { imported?: boolean })[] | undefined {
  const imported = (known ?? []).filter((r) => r.imported === true && r.task?.trim());
  if (!drafts || imported.length === 0) return drafts;
  return drafts.map((d) => {
    const row = importedMatch(d, imported);
    if (!row) return d;
    const alias = !d.id?.trim() && row.id && aliases ? (row.itemFrom && row.itemFrom === row.itemTo ? aliases.alias(row.id, { item: row.itemFrom }) : row.itemFrom ? undefined : aliases.alias(row.id)) : undefined;
    return { ...d, ...(alias ? { id: alias } : {}), imported: true };
  });
}

/** Every imported row in `root`: leaves' practice rows and headings' reservations from the learner's plan file. */
export function importedRowsOf(root: PlanNode | null | undefined): (PracticeRef | PracticeCover)[] {
  const out: (PracticeRef | PracticeCover)[] = [];
  if (root) walk(root, (n) => void out.push(...(n.practice ?? []).filter((r) => r.imported === true), ...importedCovers(n)));
  return out;
}

/** The formats `covers` hold imported rows of. */
export function importedFormats(covers: readonly Pick<PracticeCover, "format" | "imported">[]): PracticeFormat[] {
  return PRACTICE_FORMATS.filter((f) => covers.some((c) => c.format === f && c.imported === true));
}

/** The minutes of the imported reservations in `covers`, by format. */
export function importedMinutes(covers: readonly Pick<PracticeCover, "format" | "imported" | "minutes">[]): Partial<Record<PracticeFormat, number>> {
  const out: Partial<Record<PracticeFormat, number>> = {};
  for (const c of covers) if (c.imported === true) out[c.format] = (out[c.format] ?? 0) + (c.minutes ?? 0);
  return out;
}

/**
 * The minutes a unit's leaves give each activity: their must-reading and practice rows, a week split by hand's through
 * its days. Should-reading is an optional extra and counts in no activity.
 */
export function leafActivities(node: PlanNode): UnitTime {
  const out: UnitTime = { reading: 0, practice: {} };
  walk(node, (n) => {
    if ((n.children?.length ?? 0) > 0) return;
    out.reading += tierMinutes(n.materials).must;
    for (const r of n.practice ?? []) out.practice[r.format] = (out.practice[r.format] ?? 0) + r.minutes;
  });
  return out;
}

/** The formats a heading's time may name: the split's picks the units can be given, or, without the materials to tell, all its picks. */
export function pickedFormats(split: PlanSplit | null | undefined, materials?: Pick<Material, "id" | "practice" | "minutes">[]): PracticeFormat[] {
  if (!materials) return activePicks(split).map((p) => p.format);
  return pickSources(split, materials)
    .filter((p) => p.assignable)
    .map((p) => p.pick.format);
}

/**
 * A week's budgets as the drafter is given them and the checks hold it to: `weekBudgets`, with the minutes of a pick
 * that can't be assigned moved to reading. Without picks nothing is practice and reading is the split's share of the
 * week (`MUST_SHARE` before the split is decided), so a split from before formats keeps its share.
 */
export function practiceBudgets(
  split: PlanSplit | null | undefined,
  weekMinutes: number,
  materials: Pick<Material, "id" | "practice" | "minutes">[],
  covers: readonly Pick<PracticeCover, "format" | "imported">[] = [],
): ReturnType<typeof weekBudgets> {
  if (activePicks(split).length === 0) {
    // All reading is all of the week, whatever share an all-reading pick shows.
    const share = split && isAllReading(split) ? 1 : (readingShareOf(split) ?? MUST_SHARE);
    return { reading: Math.round(weekMinutes * share), practice: {} };
  }
  const budgets = weekBudgets(split, weekMinutes);
  for (const { pick, assignable } of pickSources(split, materials, covers)) {
    if (assignable) continue;
    budgets.reading += budgets.practice[pick.format] ?? 0;
    delete budgets.practice[pick.format];
  }
  return budgets;
}

/** What a unit's budgets are read against: the plan's split and time setting, and the materials the budgets are shared over. */
export interface BudgetContext {
  split?: PlanSplit | null;
  hoursPerWeek?: number;
  daysPerWeek: number;
  materials: Pick<Material, "id" | "practice" | "minutes">[];
}

/** A unit's budgets, and whether the outline stated them (`stated`) or they are today's even split of its share of the weeks. */
export interface UnitBudgets {
  reading: number;
  practice: Partial<Record<PracticeFormat, number>>;
  stated: boolean;
}

/**
 * The one reader of a unit's budgets: the minutes its `time` states, or, for a unit with none (a plan from before the
 * outline decided them), the plan-wide split of its share of the weeks (`practiceBudgets`).
 */
export function unitBudgets(root: PlanNode, node: PlanNode, ctx: BudgetContext): UnitBudgets {
  // The learner's imported rows are fixed time: a format holding them has exactly their minutes, picked or not.
  const covers = importedCovers(node);
  const imported = importedMinutes(covers);
  const withImported = (b: UnitBudgets): UnitBudgets => (covers.length === 0 ? b : { ...b, practice: { ...b.practice, ...imported } });
  if (node.time) return withImported({ reading: node.time.reading, practice: { ...node.time.practice }, stated: true });
  const minutes = budgetFor(weeksOf(root, node, ctx.daysPerWeek), ctx.hoursPerWeek) * 60;
  return withImported({ ...practiceBudgets(ctx.split, minutes, ctx.materials, covers), stated: false });
}

/**
 * The plan's totals over `weeks`: the reading each source is kept for (its budget, for a source that is read rather
 * than only practised, in list order, as the `budget-miss` check holds it), and each format's minutes of practice.
 */
export function planTotals(ctx: BudgetContext & { weeks: number }): {
  reading: { id: string; minutes: number }[];
  practice: Partial<Record<PracticeFormat, number>>;
} {
  const reading = ctx.materials.flatMap((m) => (typeof m.minutes === "number" && !isPracticeOnly(m) ? [{ id: m.id, minutes: m.minutes }] : []));
  return { reading, practice: practiceBudgets(ctx.split, budgetFor(ctx.weeks, ctx.hoursPerWeek) * 60, ctx.materials).practice };
}

/**
 * The doing minutes of the listed items a heading reserves for one format, less those `done` says a unit outside it
 * already did: what its units have of that format to do. Only reservations with a run of items count, and an item two
 * of them hold counts once. Undefined when it reserves no such run, so the format's share of the week stands (a
 * reservation without a run is reported as unsized by the checks).
 */
export function reservedRunMinutes(
  parent: PlanNode | null | undefined,
  format: PracticeFormat,
  materials: Pick<Material, "id" | "practice">[],
  done: (id: string) => Set<number> = () => new Set(),
): number | undefined {
  const positions = new Map<string, Set<number>>();
  for (const c of parent?.practiceCovers ?? []) {
    if (c.format !== format || c.id === null || !materials.find((m) => m.id === c.id)?.practice?.list) continue;
    const run = itemPositions(c);
    if (run.length === 0) continue;
    const held = positions.get(c.id) ?? new Set<number>();
    for (const n of run) held.add(n);
    positions.set(c.id, held);
  }
  if (positions.size === 0) return undefined;
  let total = 0;
  for (const [id, held] of positions) {
    const list = materials.find((m) => m.id === id)!.practice!.list!;
    const taken = done(id);
    for (const n of held) if (list.items[n - 1] && !taken.has(n)) total += itemMinutes(format, list.items[n - 1]);
  }
  return total;
}

/** Positions of a listed source that practice rows outside `parent`'s units already did. */
export function doneOutside(root: PlanNode | null | undefined, parent: PlanNode | null | undefined, id: string): Set<number> {
  const inside = new Set<string>();
  if (parent) walk(parent, (n) => void inside.add(n.id));
  const out = new Set<number>();
  if (root) {
    walk(root, (n) => {
      if (inside.has(n.id)) return;
      for (const r of n.practice ?? []) if (r.id === id && r.itemFrom) out.add(r.itemFrom);
    });
  }
  return out;
}

/**
 * `reservedRunMinutes` for every format a heading reserves a listed run of. Items are left out as done when a unit
 * outside the heading did them: by `done` when given, else by `doneOutside` over `root`.
 */
export function reservedRuns(
  parent: PlanNode | null | undefined,
  materials: Pick<Material, "id" | "practice">[],
  root?: PlanNode | null,
  done: (id: string) => Set<number> = (id) => doneOutside(root, parent, id),
): Partial<Record<PracticeFormat, number>> {
  const runs: Partial<Record<PracticeFormat, number>> = {};
  for (const f of PRACTICE_FORMATS) {
    const minutes = reservedRunMinutes(parent, f, materials, done);
    if (minutes !== undefined) runs[f] = minutes;
  }
  return runs;
}

/**
 * A week's practice minutes by format once its listed runs are known (`reservedRuns`). A format with a run gets it
 * exactly, a block format too: its units can take no other items. What that frees against the formats' shares goes to
 * the block formats without a run that the units can write themselves (a design prompt with a rubric, a mock), by
 * their shares, and to reading when there are none; a run past its share takes the excess from those blocks, none
 * below 0. Where they all have no time yet, they share it equally. A format in `imported` holds rows the learner's
 * file gave it: its minutes stand as they are, neither taking a share of the freed time nor giving any up.
 */
export function weekPracticeTime(
  budgets: { reading: number; practice: Partial<Record<PracticeFormat, number>> },
  runs: Partial<Record<PracticeFormat, number>>,
  imported: readonly PracticeFormat[] = [],
): { reading: number; practice: Partial<Record<PracticeFormat, number>> } {
  const practice = { ...budgets.practice };
  let spare = 0;
  for (const f of PRACTICE_FORMATS) {
    const run = runs[f];
    if (run === undefined || practice[f] === undefined) continue;
    spare += practice[f]! - run;
    practice[f] = run;
  }
  if (spare === 0) return { reading: budgets.reading, practice };
  const free = PRACTICE_FORMATS.filter((f) => practice[f] !== undefined && runs[f] === undefined && isBlockFormat(f) && !imported.includes(f));
  const weights = (fs: PracticeFormat[]) => (fs.some((f) => practice[f]! > 0) ? fs.map((f) => practice[f]!) : fs.map(() => 1));
  if (spare > 0) {
    const written = free.filter((f) => PRACTICE_REGISTRY[f].generated !== "never");
    if (written.length === 0) return { reading: budgets.reading + spare, practice };
    const shares = shareOut(spare, weights(written));
    written.forEach((f, i) => (practice[f] = practice[f]! + shares[i]));
    return { reading: budgets.reading, practice };
  }
  const held = free.reduce((sum, f) => sum + practice[f]!, 0);
  if (held === 0) return { reading: budgets.reading, practice };
  const cut = shareOut(Math.min(-spare, held), free.map((f) => practice[f]!));
  free.forEach((f, i) => (practice[f] = practice[f]! - cut[i]));
  return { reading: budgets.reading, practice };
}

/**
 * A week's time fitted to its `days` days of `dayBudget` minutes each, so its figures never ask for more than the days
 * hold. With `wholeBlocks` (days inside a week that reserves listed runs, `weekPracticeTime`), each block format
 * without a run gets at most the whole blocks of `blockMinutes` its minutes round to and the days have room for beside
 * reading and the other formats (the format furthest past its minutes gives one up first); `blocks` counts them. What
 * the days still have goes to the formats they write themselves without a run, by their minutes, else to reading, so
 * the days are filled. Past the days' total, reading and the per-item formats without a run give way by their minutes;
 * the formats with a run are the items the week reserved, so they stay whole. So do the formats in `imported`, which
 * hold rows the learner's file gave them: they count against the days' room but are never rounded, topped up or cut.
 */
export function fitWeekToDays(
  budgets: { reading: number; practice: Partial<Record<PracticeFormat, number>> },
  runs: Partial<Record<PracticeFormat, number>>,
  dayBudget: number,
  days: number,
  wholeBlocks: boolean,
  imported: readonly PracticeFormat[] = [],
): { reading: number; practice: Partial<Record<PracticeFormat, number>>; blocks: Partial<Record<PracticeFormat, number>> } {
  const practice = { ...budgets.practice };
  const formats = PRACTICE_FORMATS.filter((f) => practice[f] !== undefined);
  const sum = (fs: PracticeFormat[]) => fs.reduce((total, f) => total + practice[f]!, 0);
  const free = wholeBlocks ? formats.filter((f) => runs[f] === undefined && isBlockFormat(f) && !imported.includes(f)) : [];
  const blocks: Partial<Record<PracticeFormat, number>> = {};
  const size = (f: PracticeFormat) => blockMinutes(f, dayBudget);
  const room = dayBudget * days - budgets.reading - sum(formats.filter((f) => !free.includes(f)));
  for (const f of free) blocks[f] = Math.round(practice[f]! / size(f));
  const past = (f: PracticeFormat) => blocks[f]! * size(f) - practice[f]!;
  const placed = () => free.reduce((total, f) => total + blocks[f]! * size(f), 0);
  while (placed() > Math.max(0, room)) {
    const f = free.filter((f) => blocks[f]! > 0).reduce((a, b) => (past(b) > past(a) ? b : a));
    blocks[f] = blocks[f]! - 1;
  }
  for (const f of free) practice[f] = blocks[f]! * size(f);
  const left = room - placed();
  const loose = formats.filter((f) => runs[f] === undefined && !isBlockFormat(f) && !imported.includes(f));
  let reading = budgets.reading;
  if (left > 0 && wholeBlocks) {
    const written = loose.filter((f) => PRACTICE_REGISTRY[f].generated !== "never");
    if (written.length === 0) return { reading: reading + left, practice, blocks };
    const weights = written.some((f) => practice[f]! > 0) ? written.map((f) => practice[f]!) : written.map(() => 1);
    shareOut(left, weights).forEach((n, i) => (practice[written[i]] = practice[written[i]]! + n));
  } else if (left < 0) {
    const cut = shareOut(Math.min(-left, reading + sum(loose)), [reading, ...loose.map((f) => practice[f]!)]);
    reading -= cut[0];
    loose.forEach((f, i) => (practice[f] = practice[f]! - cut[i + 1]));
  }
  return { reading, practice, blocks };
}

/** A pick on the time card: its percent of the plan's time, or none with `toReading` when it can't be assigned and its time is reading. */
export interface PickPercent {
  format: PracticeFormat;
  label: string;
  focus: string;
  percent: number;
  toReading: boolean;
}

/**
 * The time card's shares of the plan's time in whole percents that sum to 100: reading, the practice of a split without
 * picks, and each pick's. A pick that can't be assigned is drafted as reading (`practiceBudgets`), so its share counts
 * as reading and it has none of its own. Rounded from the exact shares by largest remainder, ties to reading first.
 */
export function splitPercents(split: PlanSplit, materials: Pick<Material, "id" | "practice" | "minutes">[]): { reading: number; practice: number; picks: PickPercent[] } {
  // A pick the file itself made is the learner's own tasks: counted as practice though no source or writer backs it.
  const fromFile = (split.formats ?? []).filter((p) => p.reason === SPLIT_FROM_FILE).map((p) => ({ format: p.format, imported: true as const }));
  const assignable = new Map(pickSources(split, materials, fromFile).map((p) => [p.pick.format, p.assignable]));
  const formats = split.formats ?? [];
  const toReading = formats.map((p) => assignable.get(p.format) === false);
  // Whole-number weights over 100 × the picks' shares, so `shareOut` rounds exactly: a pick's is its part of the practice.
  const whole = Math.max(1, formats.reduce((sum, p) => sum + p.share, 0));
  const weights = formats.map((p) => (100 - split.readingShare) * p.share);
  const reading = split.readingShare * whole + weights.reduce((sum, w, i) => sum + (toReading[i] ? w : 0), 0);
  const practice = formats.length > 0 ? 0 : (100 - split.readingShare) * whole;
  const [readingPercent, practicePercent, ...percents] = shareOut(100, [reading, practice, ...weights.map((w, i) => (toReading[i] ? 0 : w))]);
  return {
    reading: readingPercent,
    practice: practicePercent,
    picks: formats.map((p, i) => ({ format: p.format, label: PRACTICE_REGISTRY[p.format].label, focus: p.focus, percent: percents[i], toReading: toReading[i] })),
  };
}

/**
 * The split as drafting spends it: a pick that can't be assigned is reading (`practiceBudgets`), so its share of the
 * practice time moves to the reading share and the other picks keep their proportions. All reading when none is left.
 */
export function draftedSplit(split: PlanSplit, materials: Pick<Material, "id" | "practice" | "minutes">[]): PlanSplit {
  const picks = pickSources(split, materials);
  const kept = picks.filter((p) => p.assignable).map((p) => p.pick);
  if (kept.length === picks.length) return split;
  const keptShare = kept.reduce((sum, p) => sum + p.share, 0);
  if (kept.length === 0) return { ...split, readingShare: 100, formats: [] };
  const readingShare = Math.round(split.readingShare + ((100 - split.readingShare) * (100 - keptShare)) / 100);
  const shares = kept.map((p) => Math.round((p.share / keptShare) * 100));
  const largest = shares.indexOf(Math.max(...shares));
  shares[largest] += 100 - shares.reduce((sum, n) => sum + n, 0);
  return { ...split, readingShare, formats: kept.map((p, i) => ({ ...p, share: shares[i] })) };
}

/**
 * Each picked block format's minutes over the whole plan of `planMinutes`: its share of the plan's practice, shared as
 * a week's is (`practiceBudgets`). A block comes whole, so it is budgeted over the plan rather than per week.
 */
export function planBlockBudgets(
  split: PlanSplit | null | undefined,
  planMinutes: number,
  materials: Pick<Material, "id" | "practice" | "minutes">[],
): Partial<Record<PracticeFormat, number>> {
  const { practice } = practiceBudgets(split, planMinutes, materials);
  return Object.fromEntries(PRACTICE_FORMATS.filter((f) => isBlockFormat(f) && practice[f] !== undefined).map((f) => [f, practice[f]!]));
}

/** The minutes of `format`'s practice rows in the tree's leaves that end by study day `through`. */
export function placedMinutes(root: PlanNode, format: PracticeFormat, through: number): number {
  let minutes = 0;
  walk(root, (n) => {
    if ((n.children?.length ?? 0) > 0 || n.end > through) return;
    for (const r of n.practice ?? []) if (r.format === format) minutes += r.minutes;
  });
  return minutes;
}

/** One fact per pick that can't be assigned, for the drafting call's facts. */
export function noSourceFacts(split: PlanSplit | null | undefined, materials: Pick<Material, "id" | "practice" | "minutes">[]): string[] {
  return pickSources(split, materials)
    .filter((p) => !p.assignable)
    .map((p) => `no source for ${PRACTICE_REGISTRY[p.pick.format].label}: its time goes to reading`);
}

/**
 * The materials as the planner reads them. A source that is not a book may carry a list saved before research held lists
 * to a size (`tooFineToList`): the planner reads that source whole, as research now leaves it, with its size as saved.
 * Two kinds of list stay, so what they hold still points somewhere: one whose part the allocation chose (`kept` names
 * some of its units, and its minutes are theirs, so without the list the plan would read that many minutes from the
 * start), and one whose units the plan already reads by id (a heading's covers or a unit's Read table naming one). A
 * practice-only source's list is not read, so it is left alone. Nothing is saved: every draft, re-draft and revision
 * reads the materials through this, so they all see the same list.
 */
export function withoutFineLists(materials: Material[], tree: PlanNode | null): Material[] {
  const part = (toc: ChapterList) => (keptPositions(toc)?.length ?? toc.chapters.length) < toc.chapters.length;
  const fine = new Set(materials.filter((m) => !isPracticeOnly(m) && tooFineToList(m.kind, m.toc) && !part(m.toc!)).map((m) => m.id));
  if (fine.size === 0) return materials;
  if (tree) {
    walk(tree, (n) => {
      for (const r of [...(n.covers ?? []), ...(n.materials ?? [])]) if (r.chapter) fine.delete(r.id);
    });
  }
  return materials.map((m) => (fine.has(m.id) ? { ...m, toc: null } : m));
}

/** Chapter numbers a note names: "Ch. 4 §2" → [4], "ch. 5–6" → [5, 6], "chapters 3, 7 and 9" → [3, 7, 9]. */
/**
 * A chapter list with no numbers, numbered: a list the allocation cut takes the work's own numbers from its part's
 * uses line ("ch. 1, 3, 5–6, 9"), one per chapter; a book's list without such a line takes its positions. Lists saved
 * before the cut kept their numbers lost them. Any other list without numbers (a course's modules) keeps its titles,
 * and a list with any number is left as it is.
 */
export function numberedToc(toc: ChapterList | null, uses: string | null | undefined, kind: MaterialKind): ChapterList | null {
  if (!toc || toc.chapters.some((c) => c.n !== null)) return toc;
  const named = parseChapters(uses).sort((a, b) => a - b);
  const numbers = named.length === toc.chapters.length ? named : kind === "book" ? toc.chapters.map((_, i) => i + 1) : null;
  return numbers ? { ...toc, chapters: toc.chapters.map((c, i) => ({ ...c, n: numbers[i] })) } : toc;
}

export function parseChapters(note: string | null | undefined): number[] {
  if (!note) return [];
  const out: number[] = [];
  for (const m of note.matchAll(/\b(?:ch(?:apters?|s)?\.?|chap\.?)\s*((?:\d+\s*(?:[-–—]|to|,|and|&)?\s*)+)/gi)) {
    const body = m[1];
    for (const part of body.split(/\s*(?:,|and|&)\s*/)) {
      const range = part.match(/(\d+)\s*(?:[-–—]|to)\s*(\d+)/);
      if (range) {
        const [a, b] = [Number(range[1]), Number(range[2])];
        if (b >= a && b - a < 60) for (let c = a; c <= b; c++) out.push(c);
        continue;
      }
      const single = part.match(/(\d+)/);
      if (single) out.push(Number(single[1]));
    }
  }
  return [...new Set(out)];
}

export function tierMinutes(refs: MaterialRef[] | undefined): { must: number; should: number } {
  let must = 0;
  let should = 0;
  for (const r of refs ?? []) {
    if (r.tier === "must") must += r.minutes ?? 0;
    else should += r.minutes ?? 0;
  }
  return { must, should };
}

/**
 * The leaf's time budget in minutes: a week leaf's hours, or a day's share of the learner's weekly hours over the
 * `daysInWeek` days of its week (about an hour when the hours are not known).
 */
export function budgetMinutes(node: Pick<PlanNode, "level" | "budgetHours">, hoursPerWeek?: number, daysInWeek?: number): number {
  if (node.budgetHours !== null) return node.budgetHours * 60;
  if (node.level !== "day") return 0;
  return hoursPerWeek === undefined ? 60 : dayMinutes(hoursPerWeek, daysInWeek);
}

/** The share of a leaf's budget its `must` reading should take: the rest is building. */
export const MUST_SHARE = 0.6;

interface ChapterStep {
  label: string;
  chapters: number[];
}

/** "ch. 3 after ch. 5 (Week 4)" for each place the backbone goes backwards. */
export function chapterRegressions(steps: ChapterStep[]): string[] {
  const out: string[] = [];
  let furthest = 0;
  for (const step of steps) {
    if (step.chapters.length === 0) continue;
    const first = Math.min(...step.chapters);
    if (first < furthest) out.push(`backbone ch. ${first} after ch. ${furthest} (${step.label})`);
    furthest = Math.max(furthest, ...step.chapters);
  }
  return out;
}

/**
 * Chapters up to the last reserved one that no heading reserves: of the backbone's own chapters when its list is known
 * (`listed`, which after an allocation holds only the kept ones, `listedChapters`), else every number from 1.
 */
export function chapterGaps(reserved: number[], listed?: number[]): number[] {
  if (reserved.length === 0) return [];
  const have = new Set(reserved);
  const last = Math.max(...reserved);
  const candidates = listed ?? Array.from({ length: last }, (_, i) => i + 1);
  return [...new Set(candidates)].filter((c) => c <= last && !have.has(c)).sort((a, b) => a - b);
}

/**
 * The positions of a list's kept units (`ChapterList.kept`), in order and within the list; null for a list saved before
 * the allocation kept units, where every unit is open to the outline.
 */
export function keptPositions(toc: Pick<ChapterList, "chapters" | "kept"> | null | undefined): number[] | null {
  if (!toc?.kept) return null;
  return [...new Set(toc.kept)].filter((p) => p >= 1 && p <= toc.chapters.length).sort((a, b) => a - b);
}

/** Whether the plan may read a list's unit at `position`: one it kept, or any on a list from before units were kept. */
export function isKeptUnit(toc: Pick<ChapterList, "chapters" | "kept"> | null | undefined, position: number): boolean {
  const kept = keptPositions(toc);
  return kept === null || kept.includes(position);
}

/** The backbone's kept chapter numbers as the checks name them: each chapter's own number, else its position. */
function listedChapters(toc: CheckMaterial["toc"]): number[] | undefined {
  return toc?.chapters.flatMap((c, i) => (isKeptUnit(toc, i + 1) ? [c.n ?? i + 1] : []));
}

function formatChapters(chapters: number[]): string {
  return chapters.length > 6 ? `${chapters.slice(0, 6).join(", ")}, …` : chapters.join(", ");
}

/**
 * `practice-outside`: a sourced practice row of a format the parent reserved, from a source it did not reserve; one from
 * a source some heading reserves when its parent reserved none of it; an item outside the parent's run of that source;
 * and a heading's run outside its parent's.
 * `practice-overlap`: an item another unit already did, or one two units of a level take; a run two headings reserve.
 * `practice-generated`: a row the model wrote (never an imported one) where the registry forbids it (a format never written, or recall not from
 * the unit's own reading).
 * `budget-miss`: at the top level, a unit the allocation kept (`ChapterList.kept`) that no unit reserves, or a unit of
 * that list it did not keep that one reads; on a list without kept units, a material whose units all have minutes and whose reserved units add up to more or less than its
 * budget, past `budgetMissSlack`.
 * `over-capacity`: a unit's minutes (a heading's stated `time`, a week leaf's must-reading and practice rows) past
 * `budgetCeiling` of its hours.
 * `format-total-miss`: at the top level, a picked format's minutes across the units more or less than its plan total
 * (`planTotals`), past `budgetMissSlack`.
 * `parent-miss`: a level's minutes for one activity, summed, more or less than its parent's stated minutes for it, past
 * `budgetMissSlack`.
 * `reading-over-stated`: a heading's reserved reading past `budgetCeiling` of the reading its `time` states.
 * `no-time`: a heading drafted or revised without `time`.
 */
export type BreachKind =
  | "outside"
  | "overlap"
  | "whole-book"
  | "review-before-read"
  | "over-budget"
  | "unread-reservation"
  | "practice-outside"
  | "practice-overlap"
  | "practice-generated"
  | "budget-miss"
  | "over-capacity"
  | "format-total-miss"
  | "parent-miss"
  | "reading-over-stated"
  | "no-time";

export interface Breach {
  kind: BreachKind;
  /** Position among the checked units; -1 for the parent's (its unread reservation, or its week's budget). */
  index: number;
  /** "Week 1" */
  unit: string;
  refs: ResolvedAlias[];
  /** `refs` as the prompt names them: "M1.3–M1.4"; for a practice breach, its row: 'Problems "Arrays 1–6"'. */
  names: string;
  /** The sentence the admin dock shows, in minutes and aliases; `learnerProblems` puts it in the learner's words. */
  text: string;
  /** The learner's sentence, when `text` says what the model should do rather than what the plan does. */
  learner?: string;
  /** The practice rows a practice breach names: one row each. */
  practice?: (Pick<PracticeRef, "format" | "id" | "task"> & { itemFrom?: number | null })[];
  /** The practice reservations a practice breach names: one each. */
  practiceCovers?: Pick<PracticeCover, "format" | "id" | "itemFrom" | "itemTo">[];
}

export interface LevelChecks {
  facts: string[];
  breaches: Breach[];
  /** The breaches as the learner reads them (`learnerProblems`), one line each. */
  problems: string[];
}

type CheckMaterial = Pick<Material, "id" | "toc" | "minutes" | "practice"> & {
  /** Names the material in the learner's lines; without one (tests), its id stands in. */
  title?: string;
  backbone?: boolean;
  kind?: Material["kind"];
  minutesBasis?: Material["minutesBasis"];
};

export interface LevelCheckInput {
  root: PlanNode;
  /** The units this level placed, in order, already in `root`. */
  nodes: PlanNode[];
  leaves: boolean;
  /** Whether these are the plan's top-level units. */
  top: boolean;
  /** The plan's materials, in list order, for aliases, chapter lists and sizes. */
  materials: CheckMaterial[];
  unknownIds: string[];
  /** The learner's weekly hours. With them, day leaves are checked against a day's share of the week. */
  hoursPerWeek?: number;
  /** The learner's usual study days a week, for weeks and months not planned yet. */
  daysPerWeek: number;
  /**
   * The plan's split: its reading share and the picks a week's practice is budgeted by (`practiceBudgets`). Without
   * one, `MUST_SHARE` stands in for the reading share.
   */
  split?: PlanSplit | null;
  /**
   * Which practice rows and reservations were saved before this call (revision's whole-tree checks): for those, the
   * rules on item lists and on reserved sources state facts and never breaches, so a saved row is never reported for
   * them. Rows a call adds or changes are held to the rules as drafted ones are. Left out, nothing is saved.
   */
  saved?: (node: PlanNode, row: PracticeRef | PracticeCover) => boolean;
  /**
   * Whether this level was just drafted or revised, after the outline gave headings their `time`: a heading without one
   * is then reported. A revision passes a predicate, true for the units it added or reshaped (`reshapedUnits`), so a
   * kept unit it left as it was is not. Left out (a saved tree checked as it is), a heading's missing time is a plan's
   * from before.
   */
  drafted?: boolean | ((node: PlanNode) => boolean);
}

/**
 * One practice row or reservation of one unit, as revision compares it with the saved tree: unit, row or reservation,
 * format, source, and the item positions it names, or its task when it names none. An item row is its item, so a
 * reworded task does not make it new. Minutes, done and note are left out: the model's changes to them do not either.
 */
export function practiceRowKey(nodeId: string, r: PracticeRef | PracticeCover): string {
  const what = r.itemFrom ? [r.itemFrom, r.itemTo ?? null] : [null, null, r.task ?? null];
  return JSON.stringify([nodeId, "done" in r ? "row" : "cover", r.format, r.id, ...what]);
}

/**
 * The practice rows and reservations a saved tree holds, by `practiceRowKey` and counted: a unit's rows are matched
 * to its saved ones in order, each saved one once, so a copy past the saved count is new.
 */
export function savedPracticeRows(root: PlanNode): (node: PlanNode, row: PracticeRef | PracticeCover) => boolean {
  const counts = new Map<string, number>();
  walk(root, (n) => {
    for (const r of [...(n.practice ?? []), ...(n.practiceCovers ?? [])]) counts.set(practiceRowKey(n.id, r), (counts.get(practiceRowKey(n.id, r)) ?? 0) + 1);
  });
  const savedOf = new Map<PlanNode, Set<PracticeRef | PracticeCover>>();
  return (node, row) => {
    let saved = savedOf.get(node);
    if (!saved) {
      saved = new Set();
      const used = new Map<string, number>();
      for (const r of [...(node.practice ?? []), ...(node.practiceCovers ?? [])]) {
        const key = practiceRowKey(node.id, r);
        const n = used.get(key) ?? 0;
        if (n < (counts.get(key) ?? 0)) {
          saved.add(r);
          used.set(key, n + 1);
        }
      }
      savedOf.set(node, saved);
    }
    return saved.has(row);
  };
}

/** How far must-reading may run past the plan's reading share before it is worth reporting. */
export const SHARE_TOLERANCE = 1.25;

/** Minutes a leaf's total or part may run past its tolerance too, so a short budget is not held to the minute. */
export const BUDGET_SLACK = 10;

/** How far a material's reserved units may fall from its budget: the larger of 20% and 15 minutes. Code only, never a prompt. */
export const BUDGET_MISS_SHARE = 0.2;
export const BUDGET_MISS_MINUTES = 15;

export function budgetMissSlack(budget: number): number {
  return Math.max(budget * BUDGET_MISS_SHARE, BUDGET_MISS_MINUTES);
}

/** The most a leaf's budget of `minutes`, or one part of it, holds before the checks call it over. */
export function budgetCeiling(minutes: number): number {
  return minutes * SHARE_TOLERANCE + BUDGET_SLACK;
}

type RefLike = { id: string; chapter?: number | null; activity?: RefActivity; note?: string | null; minutes?: number | null };

const isRead = (r: RefLike) => (r.activity ?? "read") === "read";
const toResolved = (r: RefLike): ResolvedAlias => ({ id: r.id, chapter: r.chapter ?? null });
/** A node's references: a heading's reservation or a leaf's Read table. */
const refsOf = (n: PlanNode): RefLike[] => [...(n.covers ?? []), ...(n.materials ?? [])];

/**
 * The checks in code that run after each drafted level. Facts describe the level for the admin panel and the eval;
 * breaches are rule violations, reported to the learner as `problems`. Each unit is held to its own time: a heading to
 * the minutes its `time` states, a week leaf to its hours, a day to its own total (so a day may be all reading or all
 * practice), a level to its parent's stated minutes per activity, and the top level to the plan's totals per format.
 */
export function levelChecks(input: LevelCheckInput): LevelChecks {
  const facts: string[] = [];
  const breaches: Breach[] = [];
  if (input.unknownIds.length > 0) facts.push(`dropped unknown ${[...new Set(input.unknownIds)].join(", ")}`);
  if (input.nodes.length === 0) return { facts, breaches, problems: [] };

  const label = (n: PlanNode) => fullLabelOf(input.root, n);
  const aliases = aliasMaterials(input.materials);
  const byId = new Map(input.materials.map((m) => [m.id, m]));
  const listed = (id: string) => (byId.get(id)?.toc?.chapters.length ?? 0) > 0;
  // A book without a list is divided by topic in notes, so several units hold it; it is never anyone's to take.
  const byTopic = (r: RefLike) => !r.chapter && !listed(r.id) && byId.get(r.id)?.kind === "book";
  // A row saved before chapters were data: the whole book, with the chapters in its note. It stands as written.
  const legacy = (r: RefLike) => !r.chapter && listed(r.id) && parseChapters(r.note).length > 0;
  // As drafted: a pick with no source is reading here too, as the leaves' budgets have it (`practiceBudgets`), and an
  // all-reading pick is all of the time whatever share it shows.
  const drafted = input.split ? draftedSplit(input.split, input.materials) : null;
  const share = drafted && isAllReading(drafted) ? 1 : (readingShareOf(drafted) ?? MUST_SHARE);
  /**
   * A heading's reading in minutes, which a source without units must be longer than to span: what its `time` states,
   * or, for a heading without one, its weeks of the learner's time at the plan's reading share.
   */
  const readingBudget = (node: PlanNode) => node.time?.reading ?? budgetFor(weeksOf(input.root, node, input.daysPerWeek), input.hoursPerWeek) * 60 * share;
  const ctx: BudgetContext = { split: input.split, hoursPerWeek: input.hoursPerWeek, daysPerWeek: input.daysPerWeek, materials: input.materials };
  /** A unit's hours in minutes: a leaf's own hours, else its weeks of the learner's time. */
  const capacity = (node: PlanNode) => (node.budgetHours !== null ? node.budgetHours * 60 : budgetFor(weeksOf(input.root, node, input.daysPerWeek), input.hoursPerWeek) * 60);
  /**
   * A unit's minutes per activity: a heading's stated `time` (undefined without one); a leaf's must-reading and practice
   * rows, a week split by hand's through its days. Should-reading is an optional extra and counts in no activity.
   */
  const activitiesOf = (node: PlanNode): UnitTime | undefined => {
    if (!input.leaves) return node.time ? { reading: node.time.reading, practice: { ...node.time.practice } } : undefined;
    return leafActivities(node);
  };
  const overCapacity = (node: PlanNode, index: number, unit: string, planned: number) => {
    const minutes = capacity(node);
    if (minutes > 0 && planned > budgetCeiling(minutes)) breach("over-capacity", index, unit, [], `${unit} plans ${planned} min in a ${node.level} of ${minutes} min.`);
  };
  // Headings: a source without units, longer than one unit's reading, may span consecutive units of this level, each
  // reserving a part of it. These are its holders, by position; any other repeat is an overlap.
  const spans = new Map<string, number[]>();
  if (!input.leaves) {
    const holders = new Map<string, { id: string; at: number[] }>();
    input.nodes.forEach((n, i) => {
      for (const r of refsOf(n).filter(isRead)) {
        if (r.chapter || listed(r.id) || byTopic(r)) continue;
        const entry = holders.get(refKey(r)) ?? { id: r.id, at: [] };
        if (entry.at.at(-1) !== i) entry.at.push(i);
        holders.set(refKey(r), entry);
      }
    });
    for (const [key, { id, at }] of holders) {
      const minutes = byId.get(id)?.minutes ?? null;
      const consecutive = at.every((i, k) => i === at[0] + k);
      if (at.length > 1 && minutes !== null && consecutive && minutes > readingBudget(input.nodes[at[0]])) spans.set(key, at);
    }
  }
  /** The minutes a reservation is known to take: a chapter's size, a legacy note's chapters, a sized whole resource or its share of a span. */
  const knownMinutes = (r: RefLike): number => {
    const m = byId.get(r.id);
    if (r.chapter) return chapterAt(m?.toc, r.chapter)?.minutes ?? 0;
    if (byTopic(r)) return 0;
    if (legacy(r)) return parseChapters(r.note).reduce((sum, n) => sum + (m?.toc?.chapters.find((c) => c.n === n)?.minutes ?? 0), 0);
    if (listed(r.id)) return 0;
    const span = spans.get(refKey(r));
    if (span) return Math.round((m?.minutes ?? 0) / span.length);
    return m?.minutes ?? 0;
  };
  const leafBudget = (node: PlanNode) => budgetMinutes(node, input.hoursPerWeek, daysInWeekOf(input.root, node, input.daysPerWeek));
  const verb = input.leaves ? "reads" : "reserves";
  const names = (refs: RefLike[]) => formatAliases(refs.map(toResolved), aliases);
  const breach = (kind: BreachKind, index: number, unit: string, refs: RefLike[], text: string, learner?: string) =>
    breaches.push({ kind, index, unit, refs: refs.map(toResolved), names: names(refs), text, ...(learner ? { learner } : {}) });
  /** 'Problems M2.4 "Group Anagrams"' for an item row, 'Problems "Arrays 1–6"' otherwise. */
  const rowLabel = (row: PracticeRef) => rowName(row.format, row.task, row.id !== null && row.itemFrom ? aliases.alias(row.id, { item: row.itemFrom }) : undefined);
  /** "Problems M2 items 1–9" for a run, "Problems M3" for a source without one. Sourced reservations only. */
  const coverLabel = (c: PracticeCover) => {
    return `${PRACTICE_REGISTRY[c.format].label} ${c.itemFrom && c.itemTo ? itemRun(aliases, c.id!, c.itemFrom, c.itemTo) : (aliases.alias(c.id!) ?? c.id!)}`;
  };
  const rowBreach = (kind: BreachKind, index: number, unit: string, row: PracticeRef, text: string): Breach => ({
    kind,
    index,
    unit,
    refs: [],
    names: rowLabel(row),
    text,
    practice: [{ format: row.format, id: row.id, task: row.task, itemFrom: row.itemFrom ?? null }],
  });
  const coverBreach = (kind: BreachKind, index: number, unit: string, c: PracticeCover, text: string): Breach => ({
    kind,
    index,
    unit,
    refs: [],
    names: coverLabel(c),
    text,
    practiceCovers: [{ format: c.format, id: c.id, itemFrom: c.itemFrom ?? null, itemTo: c.itemTo ?? null }],
  });
  const practiceBreach = (kind: BreachKind, index: number, unit: string, row: PracticeRef, text: string) => breaches.push(rowBreach(kind, index, unit, row, text));
  // The rules on item lists and on reserved sources hold what this call drafts; over saved rows they are facts.
  const newRule = (b: Breach, node: PlanNode, row: PracticeRef | PracticeCover) => (input.saved?.(node, row) ? facts.push(b.text) : breaches.push(b));

  // Where these units sit: their parent (none at the top level), its line of ancestors, and their own descendants.
  const placed = new Set(input.nodes.map((n) => n.id));
  const parent = parentOf(input.root, input.nodes[0].id);
  const parentNode = parent && parent.id !== input.root.id ? parent : null;
  const skip = new Set<string>(placed);
  for (let p = parent; p; p = parentOf(input.root, p.id)) skip.add(p.id);
  for (const n of input.nodes) walk(n, (d) => void skip.add(d.id));

  // The parent's reservation: chapter keys, plus whole reservations that admit any chapter of that resource.
  const reservedKeys = new Set<string>();
  const reservedWhole = new Set<string>();
  for (const r of (parentNode?.covers ?? []).filter(isRead)) {
    if (r.chapter) reservedKeys.add(refKey(r));
    else reservedWhole.add(r.id);
  }
  // A reservation of any kind binds the children's reads; a review cover reserves nothing for reading.
  const hasReservation = (parentNode?.covers?.length ?? 0) > 0;
  const inReservation = (r: RefLike) => reservedKeys.has(refKey(r)) || reservedWhole.has(r.id);

  // What every other unit in the plan reads or reserves, keyed to the unit that holds it. What the parent reserved is
  // left out: its own level already settled who shares it (consecutive units may share a resource too long for one),
  // so the children may read it whatever a sibling of the parent also holds.
  const taken = new Map<string, string>();
  walk(input.root, (n) => {
    if (n.id === input.root.id || skip.has(n.id)) return;
    for (const r of refsOf(n).filter(isRead)) if (!byTopic(r) && !inReservation(r) && !taken.has(refKey(r))) taken.set(refKey(r), label(n));
  });
  // Siblings: a heading holds a resource exclusively, unless it spans (`spans`); consecutive leaves may share one that
  // is too long for one of them.
  const siblingLast = new Map<string, number>();
  const sizeOf = (r: RefLike): number | null => (r.chapter ? (chapterAt(byId.get(r.id)?.toc, r.chapter)?.minutes ?? null) : (byId.get(r.id)?.minutes ?? null));
  const mayShare = (node: PlanNode, r: RefLike, index: number): boolean => {
    if (!input.leaves) return spans.has(refKey(r));
    const last = siblingLast.get(refKey(r));
    if (last === undefined || last !== index - 1) return false;
    const size = sizeOf(r);
    const budget = node.budgetHours === null && input.hoursPerWeek === undefined ? 0 : leafBudget(node);
    return size === null || budget <= 0 || size > budget * share;
  };
  const readBefore = (node: PlanNode, key: string): boolean => {
    let found = false;
    walk(input.root, (n) => {
      if (found || n.id === input.root.id || n.id === node.id || n.end >= node.start) return;
      if (refsOf(n).some((r) => isRead(r) && refKey(r) === key)) found = true;
    });
    return found;
  };

  // The parent's practice reservation binds its children's sourced rows, by source and format, for the formats it
  // reserved. A source a heading reserves anywhere is used only where it is reserved: a unit whose parent reserved none
  // of it takes none of it (the reserved-source rule). A source no heading reserves may be taken by any unit. A week
  // split by hand counts only for its own days: its reservation is what it did itself.
  const practiceReserved = parentNode?.practiceCovers ?? [];
  const reservedFormats = new Set(practiceReserved.map((c) => c.format));
  const sourceKey = (r: { format: PracticeFormat; id: string | null }) => `${r.format}:${r.id}`;
  const parentCovers = (r: { format: PracticeFormat; id: string | null }) => practiceReserved.filter((c) => c.id === r.id && c.format === r.format);
  const below = new Set<string>();
  for (const n of input.nodes) walk(n, (d) => void below.add(d.id));
  const reservedSomewhere = new Set<string>();
  walk(input.root, (n) => {
    if (!below.has(n.id) && !n.manualSplit) for (const c of n.practiceCovers ?? []) if (c.id !== null) reservedSomewhere.add(sourceKey(c));
  });
  // Item lists: an item is one position of a source's list (`id#position`). Rows of units outside this level already
  // did theirs, and this level's do theirs as it goes: an item is done once in the plan. A heading's run is held against
  // other headings' runs, less what the parent reserved (its own level settled that), and its siblings' as it goes.
  const listedSource = (id: string | null) => id !== null && aliases.items(id) > 0;
  const itemKey = (id: string, position: number) => `${id}#${position}`;
  const inRuns = (runs: PracticeCover[], position: number) => runs.some((c) => itemPositions(c).includes(position));
  const parentItems = new Set(practiceReserved.flatMap((c) => (c.id !== null ? itemPositions(c).map((n) => itemKey(c.id!, n)) : [])));
  const doneBy = new Map<string, string>();
  const heldBy = new Map<string, string>();
  walk(input.root, (n) => {
    if (n.id === input.root.id || skip.has(n.id)) return;
    for (const r of n.practice ?? []) if (r.id !== null && r.itemFrom && !doneBy.has(itemKey(r.id, r.itemFrom))) doneBy.set(itemKey(r.id, r.itemFrom), label(n));
    for (const c of n.practiceCovers ?? []) {
      if (c.id === null) continue;
      for (const k of itemPositions(c).map((p) => itemKey(c.id!, p))) if (!parentItems.has(k) && !heldBy.has(k)) heldBy.set(k, label(n));
    }
  });
  /** Where a leaf's sourced row stands: another source of a reserved format, a source reserved elsewhere, an item and whether it is inside the parent's runs, or none of these. */
  const rowPlace = (r: PracticeRef): "foreign" | "unreserved" | "free" | "outside-run" | "item" => {
    const covers = parentCovers(r);
    if (reservedFormats.has(r.format) && covers.length === 0) return "foreign";
    if (parentNode && covers.length === 0 && reservedSomewhere.has(sourceKey(r))) return "unreserved";
    if (!listedSource(r.id) || !r.itemFrom) return "free";
    const runs = covers.filter((c) => itemPositions(c).length > 0);
    return runs.length > 0 && !inRuns(runs, r.itemFrom) ? "outside-run" : "item";
  };
  /** A heading's sourced reservation: its run and the parent's runs of that source, or null when a source rule or a missing run settles it first. */
  const coverRun = (c: PracticeCover): { own: number[]; runs: PracticeCover[] } | null => {
    const covers = parentCovers(c);
    if (parentNode && covers.length === 0 && (reservedFormats.has(c.format) || reservedSomewhere.has(sourceKey(c)))) return null;
    if (!listedSource(c.id)) return null;
    const own = itemPositions(c);
    return own.length > 0 ? { own, runs: covers.filter((p) => itemPositions(p).length > 0) } : null;
  };
  // Saved rows and reservations claim their items before this level's new ones, in order, so a revision's new row or
  // run never takes an item from a saved one, whichever unit comes first. `doneRow` and `heldCover` say which saved row
  // or reservation holds an item, so it is not its own repeat.
  const doneRow = new Map<string, PracticeRef>();
  const heldCover = new Map<string, PracticeCover>();
  if (input.saved) {
    for (const n of input.nodes) {
      if (input.leaves) {
        for (const r of n.practice ?? []) {
          if (r.generated || r.id === null || !input.saved(n, r) || rowPlace(r) !== "item") continue;
          const key = itemKey(r.id, r.itemFrom!);
          if (doneBy.has(key)) continue;
          doneBy.set(key, label(n));
          doneRow.set(key, r);
        }
      } else {
        for (const c of n.practiceCovers ?? []) {
          const run = c.id !== null && input.saved(n, c) ? coverRun(c) : null;
          if (!run) continue;
          for (const p of run.own) {
            const key = itemKey(c.id!, p);
            if ((run.runs.length > 0 && !inRuns(run.runs, p)) || heldBy.has(key)) continue;
            heldBy.set(key, label(n));
            heldCover.set(key, c);
          }
        }
      }
    }
  }

  const withRefs = input.nodes.filter((n) => refsOf(n).length > 0);
  // Budgets are checked once the level holds anything to budget, and only where there is a budget: without the
  // learner's hours only week leaves carry one; with them, days do too.
  const hasRows = withRefs.length > 0 || input.nodes.some((n) => (n.practice ?? []).length > 0);
  const budgeted = (node: PlanNode) => hasRows && (node.budgetHours !== null || input.hoursPerWeek !== undefined);
  if (input.leaves && withRefs.length > 0) {
    // A unit given to practice may read nothing.
    const noMust = input.nodes.filter((n) => !(n.materials ?? []).some((r) => r.tier === "must") && (n.practice ?? []).length === 0);
    if (noMust.length > 0) facts.push(`no must: ${noMust.map(label).join(", ")}`);
  }

  input.nodes.forEach((node, index) => {
    const unit = label(node);
    const refs = refsOf(node);
    const reads = refs.filter(isRead);
    const whole = reads.filter((r) => !r.chapter && listed(r.id) && !legacy(r));
    // A book is read by chapters; any other material with units, by its units.
    const parts = whole.every((r) => byId.get(r.id)?.kind === "book") ? "chapters" : "units";
    if (whole.length > 0) {
      breach("whole-book", index, unit, whole, `${unit} refers to ${names(whole)} as a whole; use its ${parts}`, `${unit} refers to ${names(whole)} as a whole rather than by its ${parts}`);
    }
    const chaptered = reads.filter((r) => !whole.includes(r));
    if (hasReservation) {
      const outside = chaptered.filter((r) => !reservedKeys.has(refKey(r)) && !reservedWhole.has(r.id));
      if (outside.length > 0) breach("outside", index, unit, outside, `${unit} ${verb} ${names(outside)}, which ${label(parentNode!)} did not reserve`);
    }
    const byHolder = new Map<string, RefLike[]>();
    for (const r of chaptered) {
      if (byTopic(r)) continue;
      const sibling = siblingLast.get(refKey(r));
      const holder = taken.get(refKey(r)) ?? (sibling !== undefined && !mayShare(node, r, index) ? label(input.nodes[sibling]) : undefined);
      if (holder) byHolder.set(holder, [...(byHolder.get(holder) ?? []), r]);
    }
    for (const [holder, rs] of byHolder) breach("overlap", index, unit, rs, `${unit} ${verb} ${names(rs)}, which ${holder} holds`);
    for (const r of reads) siblingLast.set(refKey(r), index);

    const unread = refs.filter((r) => !isRead(r) && !readBefore(node, refKey(r)));
    if (unread.length > 0) breach("review-before-read", index, unit, unread, `${unit} reviews ${names(unread)}, which no earlier unit reads`);

    if (input.leaves) {
      const rows = node.practice ?? [];
      for (const r of rows.filter((r) => !r.generated && r.id !== null)) {
        const from = aliases.alias(r.id!) ?? r.id!;
        const what = r.itemFrom ? rowLabel(r) : `${rowLabel(r)} from ${from}`;
        const notReserved = () => `${unit} assigns ${what}, which ${label(parentNode!)} did not reserve`;
        if (listedSource(r.id) && !r.itemFrom) facts.push(`${unit} assigns ${what} without an item`);
        const place = rowPlace(r);
        // Another source of a format the parent reserved: the rule from before item lists, a breach over saved rows too.
        if (place === "foreign") {
          practiceBreach("practice-outside", index, unit, r, notReserved());
          continue;
        }
        if (place === "unreserved" || place === "outside-run") {
          newRule(rowBreach("practice-outside", index, unit, r, notReserved()), node, r);
          continue;
        }
        if (place !== "item") continue;
        const key = itemKey(r.id!, r.itemFrom!);
        if (doneRow.get(key) === r) continue;
        const holder = doneBy.get(key);
        if (holder) newRule(rowBreach("practice-overlap", index, unit, r, `${unit} assigns ${what}, which ${holder} already assigns`), node, r);
        else doneBy.set(key, unit);
      }
      // The drafter's resolver refuses these; a revision may still bring them.
      const ownReading = new Set((node.materials ?? []).filter(isRead).map((r) => r.id));
      for (const r of rows.filter((r) => r.generated && !r.imported)) {
        const why =
          r.format === "recall"
            ? r.id !== null && ownReading.has(r.id)
              ? null
              : "not from its own reading"
            : PRACTICE_REGISTRY[r.format].generated === "never" && !writtenOnFilePlan(r.format, input.split, aliases)
              ? "which is never written"
              : null;
        if (why) practiceBreach("practice-generated", index, unit, r, `${unit} writes ${rowName(r.format, r.task)} itself, ${why}`);
      }

      // A week split by hand is budgeted through its days.
      if (!budgeted(node) || (node.level !== "day" && (node.children?.length ?? 0) > 0)) return;
      const budget = leafBudget(node);
      if (budget <= 0) return;
      const { must, should } = tierMinutes(node.materials);
      const total = must + should + rows.reduce((sum, r) => sum + r.minutes, 0);
      if (node.level === "day" && total > budgetCeiling(budget)) {
        breach("over-budget", index, unit, [], `${unit} is ${total} min of reading and practice against a budget of about ${budget} min`);
      } else if (total > budget) facts.push(`${unit} over budget: ${total} of ${budget} min`);
      if (node.level !== "day") {
        const own = activitiesOf(node)!;
        overCapacity(node, index, unit, own.reading + sumPractice(own));
      }
    } else {
      // A heading is held to its own stated time: its reserved reading to the reading it gave itself, its time to its hours.
      if (node.time) {
        const known = Math.round(reads.reduce((sum, r) => sum + knownMinutes(r), 0));
        if (known > budgetCeiling(node.time.reading)) {
          breach("reading-over-stated", index, unit, [], `${unit} plans ${known} min of reading in a ${node.level} that gave itself ${node.time.reading} min for it.`);
        }
        overCapacity(node, index, unit, node.time.reading + sumPractice(node.time));
      } else if (typeof input.drafted === "function" ? input.drafted(node) : input.drafted) breach("no-time", index, unit, [], `${unit} has no time set for its activities.`);
      // Practice reservations: the parent's sources only, a listed source by a run inside the parent's, each item once.
      for (const c of (node.practiceCovers ?? []).filter((c) => c.id !== null)) {
        const covers = parentCovers(c);
        const name = coverLabel(c);
        const notReserved = () => `${unit} reserves ${name}, which ${label(parentNode!)} did not reserve`;
        if (parentNode && covers.length === 0 && (reservedFormats.has(c.format) || reservedSomewhere.has(sourceKey(c)))) {
          newRule(coverBreach("practice-outside", index, unit, c, notReserved()), node, c);
          continue;
        }
        if (!listedSource(c.id)) continue;
        const { own, runs } = coverRun(c) ?? { own: [], runs: [] };
        if (own.length === 0) {
          facts.push(`${unit} reserves ${name} without a run of items`);
          continue;
        }
        const key = (n: number) => itemKey(c.id!, n);
        // An item this run's own saved claim holds is not a repeat.
        const holderOf = (n: number) => (heldCover.get(key(n)) === c ? undefined : heldBy.get(key(n)));
        const outside = runs.length > 0 ? own.filter((n) => !inRuns(runs, n)) : [];
        const held = new Map<string, number[]>();
        for (const n of own) {
          const holder = outside.includes(n) ? undefined : holderOf(n);
          if (holder) held.set(holder, [...(held.get(holder) ?? []), n]);
        }
        if (outside.length === 0 && held.size === 0) {
          for (const n of own) if (!heldBy.has(key(n))) heldBy.set(key(n), unit);
          continue;
        }
        // Past the parent's runs or into another unit's: the run claims only its longest free stretch, so one edge off
        // by one does not report the next unit too. Nothing free, and it claims nothing.
        const free = own.filter((n) => !outside.includes(n) && !holderOf(n));
        const keep = numberRuns(free).reduce<[number, number] | null>((best, r) => (!best || r[1] - r[0] > best[1] - best[0] ? r : best), null);
        const text =
          outside.length > 0 ? notReserved() : `${unit} reserves ${name}, but ${[...held].map(([holder, ns]) => `${holder} holds ${itemAliases(aliases, c.id!, ns)}`).join(" and ")}`;
        newRule(coverBreach(outside.length > 0 ? "practice-outside" : "practice-overlap", index, unit, c, text), node, c);
        // A saved run claimed what was free before this level's new ones.
        if (input.saved?.(node, c) || !keep) continue;
        for (let n = keep[0]; n <= keep[1]; n++) heldBy.set(key(n), unit);
      }
    }
  });
  facts.push(...itemListFacts(input, aliases, parentNode, skip, label));

  // The level against what its parent stated for each activity, and the top level against the plan's totals per
  // format. Both need every unit's minutes: a heading without time is reported as such, not counted as nothing.
  const activities = input.nodes.map(activitiesOf);
  const counted = activities.every((a) => a !== undefined) ? (activities as UnitTime[]) : null;
  const given = parentNode ? unitBudgets(input.root, parentNode, ctx) : null;
  if (counted && parentNode && given?.stated) {
    const unit = label(parentNode);
    const level = `${input.nodes[0].level}s`;
    const miss = (activity: string, planned: number, stated: number) => {
      if (Math.abs(planned - stated) <= budgetMissSlack(stated)) return;
      breach("parent-miss", -1, unit, [], `${unit}'s ${level} plan ${planned} min of ${activity}; ${unit} gave itself ${stated} min.`);
    };
    miss("reading", counted.reduce((sum, a) => sum + a.reading, 0), given.reading);
    for (const f of PRACTICE_FORMATS.filter((f) => given.practice[f] !== undefined || counted.some((a) => a.practice[f] !== undefined))) {
      miss(PRACTICE_REGISTRY[f].label.toLowerCase(), counted.reduce((sum, a) => sum + (a.practice[f] ?? 0), 0), given.practice[f] ?? 0);
    }
  }
  if (counted && input.top) {
    const totals = planTotals({ ...ctx, weeks: weeksOf(input.root, input.root, input.daysPerWeek) });
    for (const [f, total] of Object.entries(totals.practice) as [PracticeFormat, number][]) {
      const planned = counted.reduce((sum, a) => sum + (a.practice[f] ?? 0), 0);
      if (Math.abs(planned - total) <= budgetMissSlack(total)) continue;
      breach("format-total-miss", -1, "The plan", [], `${PRACTICE_REGISTRY[f].label} adds up to ${planned} min across the plan; the time split gave it ${total} min.`);
    }
  }

  if (parentNode && hasReservation) {
    const readKeys = new Set(input.nodes.flatMap((n) => refsOf(n).filter(isRead).map(refKey)));
    const readIds = new Set(input.nodes.flatMap((n) => refsOf(n).filter(isRead).map((r) => r.id)));
    const unread = (parentNode.covers ?? []).filter(isRead).filter((r) => (r.chapter ? !readKeys.has(refKey(r)) : !readIds.has(r.id)));
    if (unread.length > 0) {
      const unit = label(parentNode);
      breach("unread-reservation", -1, unit, unread, `${unit} reserved ${names(unread)}, which no ${input.nodes[0].level} reads`);
    }
  }

  // The top level reserves each material whose units are all sized toward its budget: its units' minutes at headings,
  // its rows' at leaves. An unsized unit would count nothing, so a list with one is not held to its budget. A book
  // whose size is an estimate is not held either:
  // its chapters' minutes are shares of that estimate, which never cap its budget (`budgetCap`), so no set of chapters
  // need add up to it.
  if (input.top) {
    for (const m of input.materials) {
      // A list the allocation kept is read as kept: every kept unit is reserved somewhere, whatever its minutes, and no other.
      const kept = listed(m.id) ? keptPositions(m.toc) : null;
      if (kept) {
        const reserved = new Set(input.nodes.flatMap((n) => refsOf(n).filter((r) => isRead(r) && r.id === m.id).map((r) => r.chapter ?? 0)));
        const alias = aliases.alias(m.id) ?? m.id;
        const missing = kept.filter((p) => !reserved.has(p)).map((chapter) => ({ id: m.id, chapter }));
        if (missing.length > 0) {
          const what = `${missing.length === 1 ? "unit" : "units"} ${formatAliases(missing, aliases)}`;
          breach("budget-miss", -1, "The plan", [], `${alias} keeps ${what}, which no unit reserves; the plan reads every unit it keeps`);
        }
        const outside = [...reserved].filter((p) => p >= 1 && p <= m.toc!.chapters.length && !kept.includes(p)).sort((a, b) => a - b);
        if (outside.length > 0) {
          const what = formatAliases(outside.map((chapter) => ({ id: m.id, chapter })), aliases);
          breach("budget-miss", -1, "The plan", [], `${what} ${outside.length === 1 ? "is" : "are"} not among the units ${alias} keeps; the plan reads only those`);
        }
        continue;
      }
      const budget = m.minutes;
      if (!listed(m.id) || budget === null || budget === undefined || !m.toc!.chapters.every((c) => c.minutes !== null)) continue;
      if (m.kind === "book" && m.minutesBasis !== "measured") continue;
      const reads = input.nodes.flatMap((n) => refsOf(n).filter((r) => isRead(r) && r.id === m.id));
      const reserved = Math.round(reads.reduce((sum, r) => sum + (input.leaves && typeof r.minutes === "number" ? r.minutes : knownMinutes(r)), 0));
      if (Math.abs(reserved - budget) <= budgetMissSlack(budget)) continue;
      const alias = aliases.alias(m.id) ?? m.id;
      const text =
        reads.length === 0
          ? `${alias} has a budget of about ${budget} min but none of its units is reserved`
          : `${alias}'s units reserved add up to about ${reserved} min against its budget of about ${budget} min`;
      breach("budget-miss", -1, "The plan", [], text);
    }
  }

  // Block formats over the plan, as guidance and facts: what the leaves placed up to these units, against each
  // format's share of the plan's practice; and, once the plan's last unit is drafted, a picked block never placed.
  if (input.leaves) {
    const planMinutes = budgetFor(weeksOf(input.root, input.root, input.daysPerWeek), input.hoursPerWeek) * 60;
    const through = input.nodes[input.nodes.length - 1].end;
    const last = through >= input.root.end;
    for (const [f, total] of Object.entries(planBlockBudgets(input.split, planMinutes, input.materials)) as [PracticeFormat, number][]) {
      const placed = placedMinutes(input.root, f, through);
      const name = PRACTICE_REGISTRY[f].label;
      if (placed > budgetCeiling(total)) facts.push(`${name} placed so far is ${placed} min, past its about ${total} min over the plan`);
      else if (last && placed === 0 && total > 0) facts.push(`no ${name} placed over the plan, against about ${total} min for it`);
    }
  }

  const backbone = input.materials.find((m) => m.backbone);
  if (backbone) {
    const numbers = (n: PlanNode) => chapterNumbers(n, backbone);
    const steps: ChapterStep[] = input.nodes.map((n) => ({ label: label(n), chapters: numbers(n) }));
    // Start from where the plan before these units left the backbone, so an expansion continues in order.
    const before = chaptersBefore(input.root, input.nodes[0], backbone);
    facts.push(...chapterRegressions([{ label: "earlier units", chapters: before }, ...steps]));
    const listed = listedChapters(backbone.toc);
    if (input.top && !input.leaves) {
      const gaps = chapterGaps(steps.flatMap((s) => s.chapters), listed);
      if (gaps.length > 0) facts.push(`backbone ch. ${formatChapters(gaps)} not reserved`);
    }
    // A note naming a chapter the list does not hold (one the allocation cut): a fact, not a breach.
    if (listed) {
      const outside = [...new Set(steps.flatMap((s) => s.chapters))].filter((c) => !listed.includes(c)).sort((a, b) => a - b);
      if (outside.length > 0) facts.push(`backbone ch. ${formatChapters(outside)} ${input.leaves ? "read" : "reserved"} outside the kept chapters`);
    }
  }
  const named = input.materials.map((m) => ({ ...m, title: m.title ?? m.id }));
  return { facts, breaches, problems: learnerProblems(breaches, named, aliases) };
}

/** A unit's practice minutes over its formats. */
function sumPractice(time: UnitTime): number {
  return Object.values(time.practice).reduce((sum, m) => sum + (m ?? 0), 0);
}

/**
 * The breaches as the learner reads them, one line each (a breach's `learner` sentence, else its text): the list's ids
 * put in words (`plainAliases`), minutes from an hour up as "2 h 10 min", and a closing full stop. No alias, rule name
 * or "breach" reaches the learner.
 */
export function learnerProblems(breaches: Breach[], materials: NamedMaterial[], aliases: MaterialAliases): string[] {
  return breaches.map((b) => {
    const text = plainAliases(b.learner ?? b.text, materials, aliases).replace(/\b(\d+) min\b/g, (match, n: string) => (Number(n) >= 60 ? formatDayTime(Number(n)) : match));
    return /[.!?]$/.test(text) ? text : `${text}.`;
  });
}

/** "item 4", "items 3, 5–6". */
function itemsText(positions: number[]): string {
  return positions.length === 1 ? `item ${positions[0]}` : `items ${formatRuns(positions)}`;
}

/**
 * Facts on item lists once a level is checked. Headings: a run that goes back in its list, from where earlier units'
 * runs ended (as chapter regressions are); at the top, a listed source's items no heading reserves. Under a parent: the
 * items it reserved that none of its units assigns, or, for headings, reserves. They are not handed to later units.
 */
function itemListFacts(input: LevelCheckInput, aliases: MaterialAliases, parentNode: PlanNode | null, skip: ReadonlySet<string>, label: (n: PlanNode) => string): string[] {
  const facts: string[] = [];
  const base = (id: string) => aliases.alias(id) ?? id;
  const runsOf = (n: PlanNode) => (n.practiceCovers ?? []).filter((c) => c.id !== null && aliases.items(c.id) > 0 && itemPositions(c).length > 0);
  const sourceKey = (r: { format: PracticeFormat; id: string | null }) => `${r.format}:${r.id}`;
  /** Each listed source's positions in these runs, by format and source. */
  const bySource = (covers: PracticeCover[]) => {
    const out = new Map<string, { id: string; positions: number[] }>();
    for (const c of covers) {
      const entry = out.get(sourceKey(c)) ?? { id: c.id!, positions: [] };
      entry.positions.push(...itemPositions(c));
      out.set(sourceKey(c), entry);
    }
    return out;
  };
  if (!input.leaves) {
    const furthest = new Map<string, number>();
    const first = input.nodes[0];
    walk(input.root, (n) => {
      if (n.id === input.root.id || skip.has(n.id) || n.end >= first.start) return;
      for (const c of runsOf(n)) furthest.set(sourceKey(c), Math.max(furthest.get(sourceKey(c)) ?? 0, c.itemTo!));
    });
    for (const node of input.nodes) {
      for (const [k, { id, positions }] of bySource(runsOf(node))) {
        const [lo, hi] = [Math.min(...positions), Math.max(...positions)];
        const far = furthest.get(k) ?? 0;
        if (lo < far) facts.push(`${itemRun(aliases, id, lo, hi)} after item ${far} (${label(node)})`);
        furthest.set(k, Math.max(far, hi));
      }
    }
    if (input.top) {
      for (const { id, positions } of bySource(input.nodes.flatMap(runsOf)).values()) {
        const have = new Set(positions);
        const missing = Array.from({ length: aliases.items(id) }, (_, i) => i + 1).filter((n) => !have.has(n));
        if (missing.length > 0) facts.push(`${base(id)} ${itemsText(missing)} not reserved`);
      }
    }
  }
  if (parentNode) {
    for (const [k, { id, positions }] of bySource(runsOf(parentNode))) {
      const taken = new Set(
        input.leaves
          ? input.nodes.flatMap((n) => (n.practice ?? []).filter((r) => sourceKey(r) === k && r.itemFrom).map((r) => r.itemFrom!))
          : input.nodes.flatMap((n) => runsOf(n).filter((c) => sourceKey(c) === k).flatMap(itemPositions)),
      );
      const missing = [...new Set(positions)].filter((n) => !taken.has(n)).sort((a, b) => a - b);
      if (missing.length > 0) facts.push(`${itemsText(missing)} of ${base(id)} reserved by ${label(parentNode)} but not assigned`);
    }
  }
  return facts;
}

/** The backbone chapter numbers a node reads: from chapter references, or from the note of a row without one. */
function chapterNumbers(node: PlanNode, backbone: CheckMaterial): number[] {
  const out: number[] = [];
  for (const r of refsOf(node)) {
    if (r.id !== backbone.id || !isRead(r)) continue;
    if (r.chapter) out.push(chapterAt(backbone.toc, r.chapter)?.n ?? r.chapter);
    else out.push(...parseChapters(r.note));
  }
  return [...new Set(out)];
}

/** Backbone chapters read by leaves that come before `node` in plan order. */
function chaptersBefore(root: PlanNode, node: PlanNode | undefined, backbone: CheckMaterial): number[] {
  if (!node) return [];
  const out: number[] = [];
  let reached = false;
  walk(root, (n) => {
    if (reached || n.id === root.id) return;
    if (n.id === node.id) {
      reached = true;
      return;
    }
    if (n.children === null && n.end < node.start) out.push(...chapterNumbers(n, backbone));
  });
  return out;
}

/**
 * Every sibling group of a tree through `levelChecks`, in walk order. `nodes` is that walk order without the root, and
 * each breach's `index` points into it. `owners`, in the breaches' order, is the unit each one is about: the unit at its
 * index, or for a parent's breach (index -1) that parent; null for the plan's own. With `original`
 * (revision), a practice row or reservation unchanged from it is saved and the rules on item lists and reserved sources
 * state facts only for it, while a row added or changed breaches as a drafted one does; without it, every row is saved.
 */
export function treeChecks(
  root: PlanNode,
  materials: CheckMaterial[],
  opts: { granularity: Granularity; hoursPerWeek?: number; daysPerWeek: number; split?: PlanSplit | null; original?: PlanNode; drafted?: LevelCheckInput["drafted"] },
): LevelChecks & { nodes: PlanNode[]; owners: (PlanNode | null)[] } {
  const { granularity, original, ...shares } = opts;
  const saved = original ? savedPracticeRows(original) : () => true;
  const nodes: PlanNode[] = [];
  const position = new Map<string, number>();
  walk(root, (n) => {
    if (n.id === root.id) return;
    position.set(n.id, nodes.length);
    nodes.push(n);
  });
  const facts: string[] = [];
  const breaches: Breach[] = [];
  const problems: string[] = [];
  const owners: (PlanNode | null)[] = [];
  walk(root, (n) => {
    const group = n.children;
    if (!group || group.length === 0) return;
    // Leaf-ness is the level's, not the node's: a hand-split week is still a week-sized leaf of a week plan.
    const level = group[0].level;
    const leaves = level === "day" || (level === "week" && granularity === "week");
    const out = levelChecks({ root, nodes: group, leaves, top: n.id === root.id, materials, unknownIds: [], saved, ...shares });
    facts.push(...out.facts);
    breaches.push(...out.breaches.map((b) => ({ ...b, index: b.index < 0 ? -1 : position.get(group[b.index].id)! })));
    problems.push(...out.problems);
    owners.push(...out.breaches.map((b) => (b.index >= 0 ? group[b.index] : n.id === root.id ? null : n)));
  });
  return { facts, breaches, problems, nodes, owners };
}

/**
 * Chapter rows take their minutes from the list: the read rows across `nodes` that carry one chapter are rescaled so
 * they add up to its listed size, keeping the model's proportions (rounding remainder to the last row); rows that
 * all say zero share it evenly. Reviews and chapters without a size keep the model's minutes.
 */
export function sizeChapterRows(nodes: PlanNode[], materials: Pick<Material, "id" | "toc">[]): void {
  const byId = new Map(materials.map((m) => [m.id, m]));
  const groups = new Map<string, MaterialRef[]>();
  for (const node of nodes) {
    for (const row of node.materials ?? []) {
      if (!row.chapter || (row.activity ?? "read") !== "read") continue;
      const key = refKey(row);
      groups.set(key, [...(groups.get(key) ?? []), row]);
    }
  }
  for (const rows of groups.values()) {
    const size = chapterAt(byId.get(rows[0].id)?.toc, rows[0].chapter)?.minutes;
    if (!size) continue;
    const total = rows.reduce((sum, r) => sum + (r.minutes ?? 0), 0);
    let given = 0;
    rows.forEach((row, i) => {
      if (i === rows.length - 1) row.minutes = size - given;
      else {
        row.minutes = total > 0 ? Math.round(((row.minutes ?? 0) * size) / total) : Math.round(size / rows.length);
        given += row.minutes;
      }
    });
  }
}

/** Where a material is used, for the remove-material confirmation. */
export function assignmentsOf(root: PlanNode, id: string): { node: PlanNode; label: string; role: "covers" | "assigned" }[] {
  const out: { node: PlanNode; label: string; role: "covers" | "assigned" }[] = [];
  walk(root, (n) => {
    if (n.id === root.id) return;
    if (n.covers?.some((r) => r.id === id)) out.push({ node: n, label: fullLabelOf(root, n), role: "covers" });
    if (n.materials?.some((r) => r.id === id)) out.push({ node: n, label: fullLabelOf(root, n), role: "assigned" });
  });
  return out;
}

/**
 * The Read table a week split by hand was planned with: its reservation's rows that kept a tier. Empty for weeks split
 * before tiers were kept, and for headings.
 */
export function keptReadTable(covers: CoverRef[] | undefined): MaterialRef[] {
  return (covers ?? []).flatMap(({ tier, minutes, ...ref }) => (tier ? [{ ...ref, tier, minutes: minutes ?? null }] : []));
}

/**
 * A reservation the model wrote back, with the tier and minutes of the rows it had before. The model sees and writes
 * only ids and notes, so a split week's kept Read table would otherwise be lost on any revision.
 */
export function keepCoverTiers(next: CoverRef[], before: CoverRef[] | undefined): CoverRef[] {
  const old = new Map((before ?? []).filter((r) => r.tier).map((r) => [refKey(r), r]));
  if (old.size === 0) return next;
  return next.map((r) => {
    const o = old.get(refKey(r));
    return o?.tier ? { ...r, tier: o.tier, minutes: o.minutes ?? null } : r;
  });
}

/**
 * What a heading's practice reservations become when the model rewrites them. Reservations it wrote back with ids only
 * regain the `task` and `minutes` of the matching one it had before (same format and source, and the same first item for
 * a run of a listed source); values they already have are kept. One written back without its run takes back every run
 * of that source it had. The model cannot name a generated reservation: one with no source (`id:
 * null`), or a recall row that cites its reading, which `resolvePracticeCovers` drops since the reading serves no
 * practice of that format (`practiceOf`). Those carry forward unchanged, after the rewritten list. A week split by hand
 * would otherwise lose its rows on any revision.
 */
export function keepPracticeCovers(next: PracticeCover[], before: PracticeCover[] | undefined, practiceOf: (id: string) => PracticeFormat | null): PracticeCover[] {
  const sourced = (before ?? []).filter((r) => r.id !== null && practiceOf(r.id) === r.format);
  const generated = (before ?? []).filter((r) => r.id === null || practiceOf(r.id) !== r.format);
  const merge = (r: PracticeCover, o: PracticeCover): PracticeCover => ({
    ...r,
    ...(r.task === undefined && o.task !== undefined ? { task: o.task } : {}),
    ...(r.minutes === undefined && o.minutes !== undefined ? { minutes: o.minutes } : {}),
    ...(!r.itemFrom && o.itemFrom && o.itemTo ? { itemFrom: o.itemFrom, itemTo: o.itemTo } : {}),
    ...(r.imported === undefined && o.imported ? { imported: true } : {}),
  });
  // A listed source is written once however many runs the unit holds of it ("named alone"), so one written back
  // without a run takes back every run of it not already claimed; a run is claimed once.
  const claimed = new Set<PracticeCover>();
  const restored = next.flatMap((r) => {
    const same = sourced.filter((o) => o.format === r.format && o.id === r.id);
    if (r.itemFrom) {
      const o = same.find((x) => x.itemFrom === r.itemFrom && !claimed.has(x));
      if (!o) return [r];
      claimed.add(o);
      return [merge(r, o)];
    }
    const runs = same.filter((x) => x.itemFrom && x.itemTo && !claimed.has(x));
    if (runs.length > 0) {
      runs.forEach((x) => claimed.add(x));
      return runs.map((x) => merge(r, x));
    }
    const o = same.find((x) => !x.itemFrom);
    return [o ? merge(r, o) : r];
  });
  return [...restored, ...generated];
}

/** A copy of the tree without any reference to `id`. */
export function removeMaterialRefs(root: PlanNode, id: string): PlanNode {
  const next = cloneTree(root);
  walk(next, (n) => {
    if (n.covers) n.covers = n.covers.filter((r) => r.id !== id);
    if (n.materials) n.materials = n.materials.filter((r) => r.id !== id);
    // Generated practice rows have no source (`id: null`) and stay.
    if (n.practice) n.practice = n.practice.filter((r) => r.id !== id);
    if (n.practiceCovers) n.practiceCovers = n.practiceCovers.filter((r) => r.id !== id);
    if (n.covers?.length === 0) delete n.covers;
    if (n.materials?.length === 0) delete n.materials;
    if (n.practice?.length === 0) delete n.practice;
    if (n.practiceCovers?.length === 0) delete n.practiceCovers;
  });
  return next;
}

/**
 * Rewrites every reference through `ids` (short id → uuid on save). References to ids not in the map are dropped
 * and counted, which is how a reference to an unknown or removed material is kept out of the database.
 */
export function remapTreeRefs(root: PlanNode, ids: ReadonlyMap<string, string>): { root: PlanNode; dropped: number } {
  const next = cloneTree(root);
  let dropped = 0;
  const map = <T extends { id: string }>(refs: T[] | undefined): T[] | undefined => {
    if (!refs) return refs;
    const out: T[] = [];
    for (const r of refs) {
      const id = ids.get(r.id);
      if (id) out.push({ ...r, id });
      else dropped += 1;
    }
    return out.length > 0 ? out : undefined;
  };
  // Practice with no source (`id: null`, a generated row) has nothing to map and stays.
  const mapPractice = <T extends { id: string | null }>(refs: T[] | undefined): T[] | undefined => {
    if (!refs) return refs;
    const out: T[] = [];
    for (const r of refs) {
      if (r.id === null) out.push(r);
      else {
        const id = ids.get(r.id);
        if (id) out.push({ ...r, id });
        else dropped += 1;
      }
    }
    return out.length > 0 ? out : undefined;
  };
  walk(next, (n) => {
    const covers = map(n.covers);
    const materials = map(n.materials);
    const practice = mapPractice(n.practice);
    const practiceCovers = mapPractice(n.practiceCovers);
    if (covers) n.covers = covers;
    else delete n.covers;
    if (materials) n.materials = materials;
    else delete n.materials;
    if (practice) n.practice = practice;
    else delete n.practice;
    if (practiceCovers) n.practiceCovers = practiceCovers;
    else delete n.practiceCovers;
  });
  return { root: next, dropped };
}

/** The backbone, if the list has one. */
export function backboneOf(materials: Material[]): Material | null {
  return materials.find((m) => m.backbone) ?? null;
}

/** Share of materials with a year in the last two years (the eval's recency metric). */
export function recencyShare(materials: Pick<Material, "year" | "origin">[], now = new Date()): number {
  const researched = materials.filter((m) => m.origin === "research");
  if (researched.length === 0) return 0;
  const recent = researched.filter((m) => m.year !== null && m.year >= now.getFullYear() - 2).length;
  return recent / researched.length;
}

/**
 * The learner's sources as materials without reading them: what the gate produces when every link is unreachable.
 * For the drafting eval and tests, where drafting is measured on its own and nothing may touch the network. Ids are
 * `M1…Mn` in list order, titles fall back to the host or the text itself, and nothing carries a verified badge.
 */
export function learnerMaterials(sources: SourceInput[]): Material[] {
  const unique = sources.filter((s, i, all) => all.findIndex((o) => o.url === s.url) === i);
  return unique.map((source, i) => {
    const type = source.type;
    const fallback = type === "note" || type === "file" ? source.url.trim() : (hostOf(source.url) ?? source.url);
    return {
      id: shortId(i),
      origin: "learner",
      type,
      kind: learnerKind(type, source.url),
      url: source.url,
      title: clip(source.title?.trim() || fallback, 300)!,
      author: null,
      year: null,
      why: null,
      backbone: false,
      verifiedAt: null,
      fetchedTitle: null,
      recommendedBy: [],
      sig: null,
    };
  });
}
