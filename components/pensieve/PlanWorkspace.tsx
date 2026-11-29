"use client";

import { useCallback, useEffect, useRef, useState, useSyncExternalStore } from "react";
import Link from "next/link";
import { Lock } from "lucide-react";
import { unstable_rethrow, useRouter } from "next/navigation";
import { Button } from "@/components/ui/button";
import { ConversationRail } from "@/components/pensieve/ConversationRail";
import { OutOfCreditsAlert } from "@/components/pensieve/OutOfCreditsAlert";
import { MaterialsList } from "@/components/pensieve/MaterialsList";
import { ResearchProgress } from "@/components/pensieve/ResearchProgress";
import { PlanList, type WeekView } from "@/components/pensieve/draft/PlanList";
import { StatStrip } from "@/components/pensieve/draft/StatStrip";
import { KEY_ERRORS } from "@/lib/ai/models";
import { OUT_OF_CREDITS } from "@/lib/credits";
import type { Coverage, DroppedMaterial, ResearchNotice } from "@/lib/ai/research/events";
import { assignmentsOf, draftedSplit, removeMaterialRefs } from "@/lib/materials";
import { initialResearch, reduceResearch, type ResearchProgressState } from "@/lib/researchProgress";
import type { PendingSlots } from "@/components/pensieve/PlanTree";
import { adjustAnswer, adjustOpening, lengthLabel, lockLine, openRows } from "@/lib/draftPage";
import { splitWeekTime } from "@/lib/import/cover";
import { importMessages, type ImportedFile } from "@/lib/import/messages";
import { pushModelCalls } from "@/lib/modelCalls";
import { readNdjson } from "@/lib/ndjson";
import {
  applyDraftEvent,
  chatLockHint,
  collectProblems,
  nextMessageId,
  problemsText,
  toTranscript,
  type ChatMessage,
  type DraftMaterials,
  type PlanChatEvent,
  type PlanChatRequest,
  type PlanDraftEvent,
  type PlanDraftRequest,
  type PlanExpandEvent,
  type PlanExpandRequest,
  type PlanRedraftRequest,
} from "@/lib/planChat";
import { toTreeInput } from "@/lib/planInput";
import { applyRedraft, createRedraftScheduler, requestRedraft, type RedraftChange, type RedraftResult, type RedraftScheduler } from "@/lib/redraft";
import { latestChangeNote, summarizePlan } from "@/lib/planSummary";
import {
  childLevel,
  capitalize,
  childSpans,
  cloneTree,
  currentLeaf,
  findNode,
  fullLabelOf,
  labelOf,
  layout,
  lowerFirst,
  makeRoot,
  relength,
  replaceNode,
  settledWeeks,
  topLevelFor,
  topSpans,
  type Granularity,
  type PlanLevel,
  type PlanNode,
} from "@/lib/planTree";
import { installLeaveGuard } from "@/lib/leaveGuard";
import type { Material } from "@/lib/schemas/material";
import type { SourceInput } from "@/lib/schemas/source";
import { DEFAULT_DAYS_PER_WEEK, DEFAULT_HOURS_PER_WEEK, isAllReading, practiceLabelOf, totalHours, weeksLabel, type PlanSplit } from "@/lib/studyTime";
import { cn } from "@/lib/utils";

export interface PlanWorkspaceProps {
  mode: "create" | "adjust";
  topic: string;
  /** The plan's length in weeks, as the learner set it. Adjust mode reads it off the tree. */
  weeks: number;
  /** The learner's usual study days a week: weeks not split yet have this many days. */
  daysPerWeek?: number;
  granularity: Granularity;
  /** Hours a week the learner can give; six on plans that never asked. */
  hoursPerWeek?: number;
  /** Adjust mode: the plan's saved time split. Create mode: omit and the drafter decides it. */
  initialSplit?: PlanSplit | null;
  instructions?: string;
  /** Create mode: the learner's own sources, as typed. Research adds to them. */
  sources: SourceInput[];
  /** Adjust mode: the saved materials list. */
  initialMaterials?: Material[];
  /** Adjust mode: the plan as it stands. Create mode: omit and the draft streams in. */
  initialTree?: PlanNode;
  lockBefore?: number;
  trackId?: string;
  /** The learner's plan file, when the plan came from one (or the saved track did): its text rides every request, and its notes open the conversation. */
  imported?: ImportedFile;
  backHref: string;
  backLabel: string;
  heading: string;
  onConfirm: (
    tree: PlanNode,
    summary: string,
    materials: Material[],
    time: { hoursPerWeek: number; daysPerWeek: number; split: PlanSplit | null; problems?: string[] },
  ) => Promise<void>;
}

function leafLevel(level: PlanLevel, granularity: Granularity): boolean {
  return level === "day" || (level === "week" && granularity === "week");
}

/** Skeleton slots for the children a heading will get, or `null` when its children are leaves at this level. */
function slotsFor(node: PlanNode, granularity: Granularity, daysPerWeek: number): PendingSlots | null {
  const below = childLevel(node.level);
  if (!below) return null;
  return { count: childSpans(node, daysPerWeek).length, groups: !leafLevel(below, granularity) };
}

/** The code a refused user key travels with (see lib/ai/userKeyError); null for every other failure. */
const codeOf = (e: unknown): string | null => {
  const code = (e as { code?: unknown } | null)?.code;
  return typeof code === "string" && (KEY_ERRORS as readonly string[]).includes(code) ? code : null;
};

/** The reset date an out-of-credits refusal travels with (see lib/ndjson); null for every other failure. */
const refusedResetsAt = (e: unknown): string | null => {
  const { code, resetsAt } = (e as { code?: unknown; resetsAt?: unknown } | null) ?? {};
  return code === OUT_OF_CREDITS && typeof resetsAt === "string" ? resetsAt : null;
};

export function PlanWorkspace(props: PlanWorkspaceProps) {
  const { mode, topic, weeks, granularity, instructions, sources, initialTree, lockBefore = 0, trackId } = props;
  const isAdjust = mode === "adjust";

  const [tree, setTree] = useState<PlanNode>(() => (initialTree ? layout(cloneTree(initialTree)) : makeRoot([])));
  const [pending, setPending] = useState<Record<string, PendingSlots>>({});
  const [drafting, setDrafting] = useState<boolean>(!initialTree);
  const [expanding, setExpanding] = useState(false);
  const [revising, setRevising] = useState(false);
  const [summaryNote, setSummaryNote] = useState("");
  const [messages, setMessages] = useState<ChatMessage[]>(() => initialMessages(props));
  const [highlight, setHighlight] = useState<string[]>([]);
  // The learner's own opening (true) and closing (false) of rows, laid over the defaults each render.
  const [toggles, setToggles] = useState<Map<string, boolean>>(() => new Map());
  const [weekView, setWeekView] = useState<Map<string, WeekView>>(() => new Map());
  const [busy, setBusy] = useState(false);
  // From an hours or split change until its re-draft is in: the conversation waits, the time pickers stay open.
  const [redrafting, setRedrafting] = useState(false);
  const isNarrow = useSyncExternalStore(subscribeNarrow, getNarrowSnapshot, getNarrowServerSnapshot);
  const [railToggled, setRailToggled] = useState<boolean | null>(null);
  // The chat is a box in the right column on wide screens, always shown; on narrow ones it is the bottom sheet.
  const railOpen = isNarrow ? (railToggled ?? false) : true;
  const [unread, setUnread] = useState(false);
  const [input, setInput] = useState("");
  const [error, setError] = useState<string | null>(null);
  /** Set when the failure is a refused user key: the message then links to Settings. */
  const [errorCode, setErrorCode] = useState<string | null>(null);
  /** Set when a draft or chat turn was refused at zero free credits: the alert shows where that action lives. */
  const [outOfCredits, setOutOfCredits] = useState<{ resetsAt: string; from: "draft" | "chat" } | null>(null);
  const [confirming, setConfirming] = useState(false);
  // Admin dock: it lives in PageShell. This page only pushes the `call` events the server sends (admins only) into the shared store.
  // Research runs first in create mode; its list is what every unit references.
  const [materials, setMaterials] = useState<Material[]>(() => props.initialMaterials ?? []);
  const [dropped, setDropped] = useState<DroppedMaterial[]>([]);
  const [notice, setNotice] = useState<ResearchNotice | undefined>(undefined);
  // True from research's list to the allocation, which alone chooses the backbone: the list says nothing of one meanwhile.
  const [awaitingAllocation, setAwaitingAllocation] = useState(false);
  const [research, setResearch] = useState<ResearchProgressState | null>(null);
  const [coverage, setCoverage] = useState<Coverage | null>(null);
  // What research found, kept for the thin-list notice after the plan's coverage replaces `coverage`.
  const [researchCoverage, setResearchCoverage] = useState<Coverage | null>(null);
  const [coverageSource, setCoverageSource] = useState<DraftMaterials["coverageSource"]>("research");
  // The learner's hours and the plan's split: both can be changed here, and both are sent with every later request.
  const [hoursPerWeek, setHoursPerWeek] = useState<number>(props.hoursPerWeek ?? DEFAULT_HOURS_PER_WEEK);
  const [daysPerWeek, setDaysPerWeek] = useState<number>(props.daysPerWeek ?? DEFAULT_DAYS_PER_WEEK);
  const [split, setSplit] = useState<PlanSplit | null>(props.initialSplit ?? null);
  const hoursRef = useRef(hoursPerWeek);
  const daysRef = useRef(daysPerWeek);
  // The hours and split the tree was drafted for: a re-draft for a time change that fails puts the pickers back to them.
  const draftedTime = useRef({ hoursPerWeek, split });

  const railOpenRef = useRef(railOpen);
  const draftStarted = useRef(false);
  // Set once the chat has revised the plan: from then on the tree's root holds the top level's problems.
  const revisedRef = useRef(false);
  const router = useRouter();
  // Model calls spend credits: re-render the server parts (the top bar's pill) once one is over. Client state stays.
  const refreshCredits = useCallback(() => router.refresh(), [router]);

  useEffect(() => {
    railOpenRef.current = railOpen;
  }, [railOpen]);
  useEffect(() => {
    hoursRef.current = hoursPerWeek;
  }, [hoursPerWeek]);
  useEffect(() => {
    daysRef.current = daysPerWeek;
  }, [daysPerWeek]);

  // A new plan lives only in this page until it is confirmed: ask before leaving once drafting has started.
  const unsaved = mode === "create" && !confirming && (drafting || (tree.children?.length ?? 0) > 0);
  useEffect(() => {
    if (!unsaved) return;
    return installLeaveGuard(window, document, () => window.confirm("Leave this page? The plan isn't saved yet, so it will be lost."));
  }, [unsaved]);

  const pushAssistant = useCallback((text: string) => {
    setMessages((ms) => [...ms, { id: nextMessageId(), kind: "answer", text, streaming: false }]);
    if (!railOpenRef.current) setUnread(true);
  }, []);

  const streamDraft = useCallback(async () => {
    // The draft view replaces the form, or the last attempt, in place, so the window keeps its old scroll. Lower down,
    // the browser's scroll anchoring would push the research card off the top as its log grows; at the top it does not.
    window.scrollTo(0, 0);
    setDrafting(true);
    setError(null);
    setErrorCode(null);
    setOutOfCredits(null);
    setTree(makeRoot([]));
    setMaterials([]);
    setDropped([]);
    setNotice(undefined);
    setAwaitingAllocation(false);
    setCoverage(null);
    setCoverageSource("research");
    setResearchCoverage(null);
    setSplit(null);
    setResearch(initialResearch());
    const topLevel = topLevelFor(weeks);
    const spans = topSpans(weeks, daysRef.current);
    // `debug` is always requested; the server only honours it for admins, so the switch is purely a view toggle.
    const body: PlanDraftRequest = { topic, weeks, daysPerWeek: daysRef.current, granularity, instructions, materials: sources, hoursPerWeek: hoursRef.current, debug: true };
    const learnerUrls = new Set(sources.map((s) => s.url));
    // The stream is the source of truth while drafting; React state is a snapshot of these two.
    const draftRoot = makeRoot([]);
    draftRoot.len = spans.reduce((a, b) => a + b, 0);
    const slots: Record<string, PendingSlots> = { root: { count: spans.length, groups: !leafLevel(topLevel, granularity) } };
    let held: DraftMaterials = { materials: [], dropped: [], coverage: null, coverageSource: "research" };
    let decided: PlanSplit | null = null;
    const publish = () => {
      setTree(cloneTree(layout(draftRoot, 1, new Set(Object.keys(slots)))));
      setPending({ ...slots });
    };
    try {
      const response = await fetch("/api/plan/draft", {
        method: "POST",
        headers: { "content-type": "application/json" },
        body: JSON.stringify(body),
      });
      let finished = false;
      await readNdjson<PlanDraftEvent>(response, (event) => {
        if (event.type === "call") {
          pushModelCalls([event.call]);
        } else if (event.type.startsWith("research.")) {
          const researchEvent = event as Extract<PlanDraftEvent, { type: `research.${string}` }>;
          setResearch((r) => reduceResearch(r ?? initialResearch(), researchEvent, learnerUrls));
          if (researchEvent.type === "research.done") {
            held = applyDraftEvent(held, researchEvent);
            setMaterials(held.materials);
            setDropped(held.dropped);
            setNotice(researchEvent.notice);
            setAwaitingAllocation(true);
            setCoverage(held.coverage);
            setCoverageSource(held.coverageSource);
            setResearchCoverage(held.coverage);
            publish();
          }
        } else if (event.type === "allocated") {
          // The list the draft is written against: the nodes' chapter positions refer to it, not to research's.
          held = applyDraftEvent(held, event);
          setAwaitingAllocation(false);
          setMaterials(held.materials);
          setDropped(held.dropped);
          setCoverage(held.coverage);
          setCoverageSource(held.coverageSource);
        } else if (event.type === "split") {
          decided = event.split;
          setSplit(event.split);
        } else if (event.type === "node") {
          const parent = findNode(draftRoot, event.parentId);
          if (!parent) return;
          const firstChild = !parent.children || parent.children.length === 0;
          parent.children = [...(parent.children ?? []), event.node];
          const slot = slots[event.parentId];
          if (slot) {
            if (slot.count <= 1) delete slots[event.parentId];
            else slots[event.parentId] = { ...slot, count: slot.count - 1 };
          }
          // Only the first branch is planned in detail at creation: the first unit, then its first child.
          if (firstChild && onFirstBranch(draftRoot, event.parentId)) {
            const kids = slotsFor(event.node, granularity, daysRef.current);
            if (kids) slots[event.node.id] = kids;
          }
          publish();
        } else if (event.type === "finish") {
          finished = true;
          setAwaitingAllocation(false);
          setTree(layout(event.root));
          setPending({});
          setDrafting(false);
          pushAssistant(withProblems(draftedText(layout(event.root), weeks, held.materials, decided), collectProblems(event.root)));
        } else if (event.type === "error") {
          throw Object.assign(new Error(event.message), { code: event.code });
        }
      });
      if (!finished) throw new Error("The draft ended early. Try again.");
    } catch (err) {
      setDrafting(false);
      setAwaitingAllocation(false);
      setPending({});
      setResearch((r) => (r ? { ...r, running: false, reading: null } : r));
      const resetsAt = refusedResetsAt(err);
      if (resetsAt) {
        setOutOfCredits({ resetsAt, from: "draft" });
      } else {
        setError(err instanceof Error ? err.message : "Drafting failed. Try again.");
        setErrorCode(codeOf(err));
      }
    } finally {
      refreshCredits();
    }
  }, [topic, weeks, granularity, instructions, sources, pushAssistant, refreshCredits]);

  useEffect(() => {
    if (initialTree || draftStarted.current) return;
    draftStarted.current = true;
    void streamDraft();
  }, [initialTree, streamDraft]);

  // While the draft streams in, the plan is the length the learner set; units still planning count as they were.
  const planWeeks = drafting || !tree.children || tree.children.length === 0 ? weeks : settledWeeks(tree, Object.keys(pending), daysPerWeek);
  // The latest change lives in the chat by Undo, and Adjust's lock in its own line: neither is in the summary.
  const summary = drafting ? "" : summarizePlan(tree, props.imported ? null : topic, daysPerWeek);

  // A re-draft is built when it fires, from the workspace as it is then (a days change may have come since).
  const redraftFrom = useRef<() => { tree: PlanNode; summaryNote: string; time: typeof draftedTime.current; body: PlanRedraftRequest }>(null);
  useEffect(() => {
    redraftFrom.current = () => ({
      tree,
      summaryNote,
      time: { hoursPerWeek, split },
      body: {
        mode,
        topic,
        weeks: planWeeks,
        daysPerWeek,
        granularity,
        instructions,
        materials,
        hoursPerWeek,
        split,
        tree: toTreeInput(tree),
        lockBefore: isAdjust ? lockBefore : undefined,
        trackId,
        scope: { kind: "plan" },
        importText: props.imported?.text,
        debug: true,
      },
    });
  });
  const lastChange = useRef<RedraftChange | null>(null);
  const redraft = useRef<RedraftScheduler<RedraftChange>>(null);
  useEffect(() => {
    const scheduler = createRedraftScheduler<RedraftChange, { before: PlanNode; prevNote: string; result: RedraftResult; time: typeof draftedTime.current }>({
      run: async (_change, signal) => {
        const from = redraftFrom.current!();
        const result = await requestRedraft(from.body, { signal, onCall: (call) => pushModelCalls([call]) });
        return { before: from.tree, prevNote: from.summaryNote, result, time: from.time };
      },
      onDone: (change, { before, prevNote, result, time }) => {
        draftedTime.current = time;
        // As a chat revision lands: the learner can undo it, and confirming saves the new tree's problems.
        const applied = applyRedraft({ tree: before, summaryNote: prevNote }, change, result);
        setTree(applied.tree);
        setMessages((ms) => [...ms, ...applied.messages]);
        setHighlight(applied.highlight);
        setSummaryNote(applied.summaryNote);
        revisedRef.current = true;
        if (!railOpenRef.current) setUnread(true);
        refreshCredits();
      },
      onFail: (_change, err) => {
        // The open weeks still have the time they were drafted with, so the pickers go back to it.
        const back = draftedTime.current;
        setHoursPerWeek(back.hoursPerWeek);
        setSplit(back.split);
        const kept = `The plan keeps the time it was drafted for: ${back.hoursPerWeek} h a week.`;
        const resetsAt = refusedResetsAt(err);
        if (resetsAt) setOutOfCredits({ resetsAt, from: "chat" });
        setMessages((ms) => [...ms, { id: nextMessageId(), kind: "sys", text: `${resetsAt || !(err instanceof Error) ? "The re-draft failed." : err.message} ${kept}` }]);
        if (!railOpenRef.current) setUnread(true);
        refreshCredits();
      },
      onBusy: setRedrafting,
    });
    redraft.current = scheduler;
    return () => scheduler.cancel();
  }, [refreshCredits]);

  /** Re-drafts the open part of the plan once the learner stops changing the time; the latest change wins. */
  function scheduleRedraft(change: RedraftChange) {
    lastChange.current = change;
    redraft.current?.schedule(change);
  }

  async function expand(nodeId: string, reason: "expand" | "split", splitDays?: number) {
    const node = findNode(tree, nodeId);
    if (!node || busy || drafting || expanding || redrafting) return;
    const days = reason === "split" ? (splitDays ?? node.len) : undefined;
    const slots = days !== undefined ? { count: days, groups: false } : slotsFor(node, granularity, daysPerWeek);
    if (!slots) return;
    // A split that fails puts the week back as it was: its length, its Read table, no partial days.
    const before = cloneTree(node);
    // A week split into another number of days takes that length now, so the days stream into the right span.
    if (days !== undefined && days !== node.len) {
      setTree((t) => {
        const next = cloneTree(t);
        const week = findNode(next, nodeId);
        if (week) week.len = days;
        return layout(next);
      });
    }
    setExpanding(true);
    setError(null);
    setErrorCode(null);
    setOutOfCredits(null);
    setPending((p) => ({ ...p, [nodeId]: slots }));
    setToggles((t) => new Map(t).set(nodeId, true));
    const body: PlanExpandRequest = {
      topic,
      weeks: planWeeks,
      daysPerWeek,
      granularity,
      instructions,
      materials,
      hoursPerWeek,
      split,
      tree: toTreeInput(tree),
      nodeId,
      reason,
      splitDays: days,
      importText: props.imported?.text,
      debug: true,
    };
    const label = fullLabelOf(tree, node);
    try {
      const response = await fetch("/api/plan/expand", {
        method: "POST",
        headers: { "content-type": "application/json" },
        body: JSON.stringify(body),
      });
      let finished = false;
      await readNdjson<PlanExpandEvent>(response, (event) => {
        if (event.type === "call") {
          pushModelCalls([event.call]);
        } else if (event.type === "child") {
          setTree((t) => {
            const next = cloneTree(t);
            const parent = findNode(next, nodeId);
            if (!parent) return t;
            parent.children = [...(parent.children ?? []), event.node];
            if (reason === "split") splitWeek(parent, props.imported ? hoursPerWeek : null);
            return layout(next, 1, new Set([nodeId]));
          });
          setPending((p) => {
            const slot = p[nodeId];
            if (!slot) return p;
            const next = { ...p };
            if (slot.count <= 1) delete next[nodeId];
            else next[nodeId] = { ...slot, count: slot.count - 1 };
            return next;
          });
        } else if (event.type === "finish") {
          finished = true;
          const planned = event.children.map((c) => c.title);
          setTree((t) => {
            const next = cloneTree(t);
            const parent = findNode(next, nodeId);
            if (!parent) return t;
            parent.children = event.children;
            // The level planned inside this node: its problems are replaced with the ones just found.
            if (event.problems.length > 0) parent.problems = event.problems;
            else delete parent.problems;
            if (reason === "split") splitWeek(parent, props.imported ? hoursPerWeek : null);
            return layout(next);
          });
          setPending((p) => {
            const next = { ...p };
            delete next[nodeId];
            return next;
          });
          const shown = planned.slice(0, 3).map(lowerFirst).join(", ");
          const more = planned.length > 3 ? ` and ${planned.length - 3} more` : "";
          if (reason === "split") {
            setMessages((ms) => [...ms, { id: nextMessageId(), kind: "sys", text: `You split ${label} into ${planned.length} day${planned.length === 1 ? "" : "s"} by hand. The rest of the plan stays in weeks.` }]);
          } else {
            pushAssistant(withProblems(`Planned ${label}: ${shown}${more}. Say "collapse ${label.toLowerCase()} back" if you would rather leave it for later.`, event.problems));
          }
        } else if (event.type === "error") {
          throw Object.assign(new Error(event.message), { code: event.code });
        }
      });
      if (!finished) throw new Error("Planning ended early. Try again.");
    } catch (err) {
      setPending((p) => {
        const next = { ...p };
        delete next[nodeId];
        return next;
      });
      if (reason === "split") setTree((t) => layout(replaceNode(t, before)));
      setError(err instanceof Error ? err.message : "Planning failed. Try again.");
      setErrorCode(codeOf(err));
    } finally {
      setExpanding(false);
      refreshCredits();
    }
  }

  async function send() {
    const text = input.trim();
    // A chat turn mid-re-draft would revise a tree the re-draft is about to replace.
    if (!text || busy || drafting || expanding || redrafting || outOfCredits?.from === "draft") return;
    const userMessage: ChatMessage = { id: nextMessageId(), kind: "user", text };
    const history = [...messages, userMessage];
    setMessages(history);
    setInput("");
    setBusy(true);
    setError(null);
    setErrorCode(null);
    setOutOfCredits(null);

    const body: PlanChatRequest = {
      mode,
      topic,
      weeks: planWeeks,
      daysPerWeek,
      granularity,
      instructions,
      materials,
      hoursPerWeek,
      split,
      tree: toTreeInput(tree),
      lockBefore: isAdjust ? lockBefore : undefined,
      trackId,
      transcript: toTranscript(history),
      importText: props.imported?.text,
      debug: true,
    };

    let activeId: string | null = null;
    let activeKind: "answer" | "change" | null = null;
    let treeBefore = tree;
    let noteBefore = summaryNote;
    let changeText = "";

    const appendText = (delta: string) => {
      if (!activeId) {
        activeId = nextMessageId();
        activeKind = "answer";
        const id = activeId;
        setMessages((ms) => [...ms, { id, kind: "answer", text: delta, streaming: true }]);
        return;
      }
      const id = activeId;
      if (activeKind === "change") changeText += delta;
      setMessages((ms) =>
        ms.map((m) => (m.id === id && (m.kind === "answer" || m.kind === "change") ? { ...m, text: m.text + delta } : m)),
      );
    };

    try {
      const response = await fetch("/api/plan/chat", {
        method: "POST",
        headers: { "content-type": "application/json" },
        body: JSON.stringify(body),
      });
      await readNdjson<PlanChatEvent>(response, (event) => {
        switch (event.type) {
          case "call":
            pushModelCalls([event.call]);
            break;
          case "text":
            appendText(event.text);
            break;
          case "revising":
            setRevising(true);
            break;
          case "revised": {
            setRevising(false);
            const emptyAnswerId = activeKind === "answer" ? activeId : null;
            const changeId = nextMessageId();
            const prevTree = treeBefore;
            const prevNote = noteBefore;
            const next = layout(event.tree);
            setMessages((ms) => {
              const kept = ms.filter((m) => !(m.id === emptyAnswerId && m.kind === "answer" && m.text.trim() === ""));
              return [
                ...kept,
                {
                  id: changeId,
                  kind: "change",
                  text: "",
                  level: event.changed.level,
                  nodeIds: event.changed.ids,
                  tags: event.changed.tags,
                  prevTree,
                  prevNote,
                  undone: false,
                  streaming: true,
                },
              ];
            });
            activeId = changeId;
            activeKind = "change";
            changeText = "";
            treeBefore = next;
            setTree(next);
            revisedRef.current = true;
            const found = problemsText(event.problems);
            if (found) setMessages((ms) => [...ms, { id: nextMessageId(), kind: "sys", text: found }]);
            setHighlight(event.changed.ids);
            setSummaryNote("");
            noteBefore = "";
            break;
          }
          case "finish":
            break;
          case "error":
            throw Object.assign(new Error(event.message), { code: event.code });
        }
      });
      if (activeKind === "change") setSummaryNote(latestChangeNote(changeText));
    } catch (err) {
      const resetsAt = refusedResetsAt(err);
      if (resetsAt) {
        setOutOfCredits({ resetsAt, from: "chat" });
      } else {
        const message = err instanceof Error ? err.message : "Something went wrong. Try again.";
        setMessages((ms) => [...ms, { id: nextMessageId(), kind: "sys", text: message }]);
      }
    } finally {
      setRevising(false);
      setBusy(false);
      refreshCredits();
      const id = activeId;
      if (id) {
        setMessages((ms) =>
          ms.map((m) => (m.id === id && (m.kind === "answer" || m.kind === "change") ? { ...m, streaming: false } : m)),
        );
      }
      if (!railOpenRef.current) setUnread(true);
    }
  }

  function removeMaterial(id: string) {
    const removed = materials.find((m) => m.id === id);
    setMaterials((ms) => ms.filter((m) => m.id !== id));
    setTree((t) => layout(removeMaterialRefs(t, id)));
    if (removed) setMessages((ms) => [...ms, { id: nextMessageId(), kind: "sys", text: `Removed ${removed.title} from the materials and from the units that used it.` }]);
  }

  // With nothing drafted yet (a draft that failed), a time change is only kept for the next draft.
  const hasPlan = (tree.children?.length ?? 0) > 0;

  function changeHours(hours: number) {
    if (hours === hoursPerWeek) return;
    setHoursPerWeek(hours);
    const set = `Time set to ${hours} h a week, about ${totalHours(planWeeks, hours)} hours in all.`;
    if (!hasPlan) {
      draftedTime.current = { ...draftedTime.current, hoursPerWeek: hours };
      setTimeNote(`${set} Units planned from here on use it.`);
      return;
    }
    // The outline decides each unit's time, so the units not started yet are re-drafted for the new hours.
    setTimeNote(`${set} The open weeks get re-drafted for it.`);
    scheduleRedraft({ kind: "hours", hours });
  }

  function changeDays(days: number) {
    if (days === daysPerWeek) return;
    setDaysPerWeek(days);
    // Weeks not split yet take the new number of days; weeks already split keep theirs.
    setTree((t) => relength(t, daysPerWeek, days, isAdjust ? lockBefore : 0));
    setTimeNote(`Set to ${days} study day${days === 1 ? "" : "s"} a week. Weeks you split from here on have ${days} day${days === 1 ? "" : "s"}; weeks already split keep theirs.`);
    // A re-draft under way was built from the weeks before this change: start it again from these.
    if (redrafting && lastChange.current) redraft.current?.schedule(lastChange.current);
  }

  function changeSplit(next: PlanSplit) {
    setSplit(next);
    const drafted = draftedSplit(next, materials);
    const set = `The plan now spends about ${drafted.readingShare}% of your time reading${isAllReading(drafted) ? "" : ` and the rest on ${practiceLabelOf(drafted)}`}.`;
    if (!hasPlan) {
      draftedTime.current = { ...draftedTime.current, split: next };
      setTimeNote(`${set} Units planned from here on follow it.`);
      return;
    }
    setTimeNote(`${set} The open weeks get re-drafted to follow it.`);
    scheduleRedraft({ kind: "split" });
  }

  /** One sys line for time changes, replaced as the learner keeps adjusting, so the rail is not flooded. */
  function setTimeNote(text: string) {
    setMessages((ms) => {
      const last = ms[ms.length - 1];
      if (last && last.kind === "sys" && last.id.startsWith("time-")) return [...ms.slice(0, -1), { ...last, text }];
      return [...ms, { id: `time-${nextMessageId()}`, kind: "sys", text }];
    });
  }

  function undo(messageId: string) {
    const target = messages.find((m) => m.id === messageId);
    // The re-draft under way would land on top of the undone tree.
    if (!target || target.kind !== "change" || target.undone || redrafting) return;
    setTree(layout(cloneTree(target.prevTree)));
    setSummaryNote(target.prevNote);
    setHighlight(target.nodeIds);
    setMessages((ms) => ms.map((m) => (m.id === messageId && m.kind === "change" ? { ...m, undone: true } : m)));
  }

  async function confirm() {
    setConfirming(true);
    setError(null);
    setErrorCode(null);
    setOutOfCredits(null);
    try {
      // The latest tree's root says what is wrong with the top level. A plan adjusted without a revision has not been
      // checked here, so its saved problems are left as they are.
      const problems = mode === "create" || revisedRef.current ? (tree.problems ?? []) : undefined;
      await props.onConfirm(tree, summary, materials, { hoursPerWeek, daysPerWeek, split, problems });
    } catch (err) {
      unstable_rethrow(err);
      setError(err instanceof Error ? err.message : "Could not save the plan. Try again.");
      setConfirming(false);
    }
  }

  const tops = tree.children ?? [];
  const topLevel = tops[0]?.level ?? topLevelFor(weeks);
  // The import's suggestions are for its draft; a saved imported track being adjusted gets the adjust ones.
  const suggestions = props.imported && !isAdjust
    ? ["Split the first week into days", "Why is this row under Other?"]
    : isAdjust
      ? ["Add two more days on caching", "Why is the next week next?", "Swap the last two weeks"]
      : topLevel === "day"
        ? ["Why is this first?", "Add a day on the hardest part", "Make it one day shorter"]
        : topLevel === "month"
          ? ["Why is month 2 before month 3?", "Last month should be 2 weeks", "Swap months 3 and 4"]
          : ["Why is week 2 before week 3?", "Expand week 2", "Swap weeks 3 and 4"];
  const streaming = drafting || expanding;
  const chatLock = chatLockHint({ drafting, draftRefused: outOfCredits?.from === "draft" });
  const researching = drafting && !!research?.running;
  const canConfirm = !streaming && !revising && !busy && !redrafting && !confirming && tops.length > 0;
  const current = isAdjust ? currentLeaf(tree) : null;
  // While research runs the card says what is happening; the status line starts with the draft.
  const draftingText = researching
    ? ""
    : drafting
    ? `Drafting ${countArrived(tree)} of ${countExpected(tree, pending)} units…`
    : expanding
      ? "Planning in detail…"
      : revising
        ? "Revising the plan…"
        : redrafting
          ? "Re-drafting the open weeks…"
          : "";

  const open = openRows(tree, mode, current?.id ?? null, toggles);
  const locks = isAdjust ? lockLine(tree, lockBefore) : null;
  const sourceLabel = props.imported?.fileName ?? (materials.some((m) => m.origin === "research") ? "researched" : null);
  const firstReady = drafting && tops.length > 0 && !pending[tops[0].id] ? `${labelOf(tree, tops[0])} is ready to read` : "";

  const materialsList = (
    <MaterialsList
      topic={topic}
      materials={materials}
      dropped={dropped}
      notice={notice}
      awaitingBackbone={awaitingAllocation}
      coverage={coverage}
      coverageSource={coverageSource}
      researchCoverage={researchCoverage}
      totalHours={totalHours(planWeeks, hoursPerWeek)}
      usesOf={(id) => assignmentsOf(tree, id).map(({ label, role }) => ({ label, role }))}
      onRemove={streaming || busy || redrafting || confirming ? undefined : removeMaterial}
      onResearchAgain={isAdjust || streaming || busy || redrafting || confirming ? undefined : () => void streamDraft()}
      found={researching ? research?.found : undefined}
      fold={isNarrow}
    />
  );

  return (
    // Full width up to the page's own cap. The pages that hold this put w-full on their main, which would otherwise shrink
    // to its content, and the columns with it.
    // On wide screens the page's bottom padding (PageShell's pb-24) moves inside the plan column, so the grid row runs to
    // the page's end and the sticky right column is never pushed up past the top of the screen at the end of a scroll.
    <div className="w-full space-y-6 min-[901px]:-mb-24">
      <div className="space-y-3 pb-1">
        <div className="text-[13px] text-foreground/60">
          <Link href={props.backHref} className="hover:text-primary">
            ← {props.backLabel}
          </Link>
        </div>
        <h1 className="font-heading text-[28px] leading-[1.1]">{props.heading}</h1>
        <Subtitle text={summary} loading={drafting} />
      </div>

      <div className="grid items-start gap-7 min-[901px]:grid-cols-[minmax(0,1fr)_340px]">
        <div className="flex min-w-0 flex-col gap-4 max-[900px]:pb-[72px] min-[901px]:pb-24">
          <StatStrip
            lengthLabel={lengthLabel(planWeeks, daysPerWeek, tops)}
            topLevel={topLevel}
            hoursPerWeek={hoursPerWeek}
            daysPerWeek={daysPerWeek}
            split={split}
            deciding={drafting && !split}
            totalHours={totalHours(planWeeks, hoursPerWeek)}
            materials={materials}
            sourceLabel={sourceLabel}
            disabled={streaming || busy || confirming || researching}
            onChangeHours={changeHours}
            // A one-week plan is its days: a different number is a change to ask for in the conversation.
            onChangeDays={topLevel === "day" ? undefined : changeDays}
            onChangeSplit={changeSplit}
          />
          {locks && (
            <div className="flex items-center gap-2.5 rounded-[14px] bg-neutral-200 px-3.5 py-[9px] text-[12.5px] text-neutral-800">
              <Lock className="size-3.5 shrink-0 opacity-80" strokeWidth={2.75} aria-hidden />
              <span>{locks}</span>
            </div>
          )}
          {/* The live region stays mounted so a screen reader announces its text when it changes. */}
          <div role="status" className={draftingText ? "flex flex-wrap items-center gap-2.5 px-1 text-[13px] text-neutral-800" : "sr-only"}>
            {draftingText && (
              <>
                <span className="caret-blink size-2 rounded-full bg-primary" />
                {draftingText}
                {firstReady && <span className="ml-auto text-[12px] text-muted-foreground">{firstReady}</span>}
              </>
            )}
          </div>
          {outOfCredits?.from === "draft" ? (
            <>
              <OutOfCreditsAlert resetsAt={outOfCredits.resetsAt} onRetry={props.imported ? undefined : () => void streamDraft()} />
              <div className="flex flex-col gap-2.5" aria-hidden>
                <div className="h-[58px] rounded-3xl bg-foreground/[0.04]" />
                <div className="h-[58px] rounded-3xl bg-foreground/[0.03]" />
              </div>
            </>
          ) : researching && research ? (
            <>
              <ResearchProgress state={research} totalHours={totalHours(weeks, hoursPerWeek)} />
              <div className="flex flex-col gap-2.5">
                <div className="flex min-h-[58px] items-center rounded-3xl bg-foreground/[0.05] px-[22px] text-[13px] text-muted-foreground max-[900px]:px-4">
                  {capitalize(topLevel)}s start drafting as soon as the materials list is set.
                </div>
                <div className="h-[58px] rounded-3xl bg-foreground/[0.04]" aria-hidden />
                <div className="h-[58px] rounded-3xl bg-foreground/[0.03]" aria-hidden />
              </div>
            </>
          ) : (
            <PlanList
              root={tree}
              materials={materials}
              hoursPerWeek={hoursPerWeek}
              daysPerWeek={daysPerWeek}
              open={open}
              weekView={weekView}
              highlight={new Set(highlight)}
              lockBefore={isAdjust ? lockBefore : 0}
              currentLeafId={current?.id ?? null}
              pending={pending}
              busy={streaming || busy || redrafting}
              onToggleOpen={(id) => setToggles((t) => new Map(t).set(id, !open.has(id)))}
              onSetView={(id, view) => setWeekView((v) => new Map(v).set(id, view))}
              onExpand={(id) => void expand(id, "expand")}
              onSplit={(id, days) => void expand(id, "split", days)}
            />
          )}
          {isNarrow && materialsList}
          <div className="flex flex-wrap items-center gap-3.5 pt-2">
            <Button onClick={confirm} disabled={!canConfirm}>
              Confirm plan
            </Button>
            {error && !drafting && tops.length === 0 && !props.imported && (
              <Button variant="secondary" onClick={() => void streamDraft()}>
                Try again
              </Button>
            )}
          </div>
          {error && (
            <p className="text-sm text-red-600">
              {error}
              {errorCode && (
                <>
                  {" "}
                  <Link href="/settings" className="underline">
                    Open Settings
                  </Link>
                </>
              )}
            </p>
          )}
        </div>

        {/* The materials and the chat stay in view while the plan scrolls: the column is the screen's height less 20px above
            and below. The materials scroll inside at most 55% of it, and never into the chat's 320px (plus the 16px gap). */}
        <div className="flex min-w-0 flex-col gap-4 min-[901px]:sticky min-[901px]:top-5 min-[901px]:h-[calc(100dvh-40px)]">
          {!isNarrow && <div className="min-h-0 max-h-[min(55%,calc(100%-336px))] shrink overflow-y-auto overflow-x-hidden">{materialsList}</div>}
          <ConversationRail
            mode={mode}
            messages={messages}
            open={railOpen}
            unread={unread}
            busy={busy || streaming || redrafting || chatLock !== null}
            disabledHint={chatLock ?? undefined}
            input={input}
            suggestions={suggestions}
            onToggle={() => {
              setRailToggled(!railOpen);
              setUnread(false);
            }}
            onInputChange={setInput}
            onSend={() => void send()}
            onUndo={undo}
            notice={
              outOfCredits?.from === "chat" ? (
                <OutOfCreditsAlert resetsAt={outOfCredits.resetsAt} onClose={() => setOutOfCredits(null)} />
              ) : undefined
            }
          />
        </div>
      </div>
    </div>
  );
}

/**
 * The page's subtitle, the plan's summary: grey lines while the draft streams in. At 900px and under it is cut to three
 * lines with More / Less, offered only when three lines don't hold it (measured as PlanGlance's summary is).
 */
function Subtitle({ text, loading }: { text: string; loading: boolean }) {
  const [open, setOpen] = useState(false);
  const [clipped, setClipped] = useState(false);
  const ref = useRef<HTMLParagraphElement>(null);

  useEffect(() => {
    const el = ref.current;
    if (!el) return;
    const measure = () => setClipped(el.scrollHeight > el.clientHeight + 1);
    measure();
    const observer = new ResizeObserver(measure);
    observer.observe(el);
    return () => observer.disconnect();
  }, [text, loading]);

  if (loading) {
    return (
      <div aria-hidden className="max-w-[720px]">
        <span className="skeleton-bar my-1.5 h-[11px] w-[88%]" />
        <span className="skeleton-bar h-[11px] w-[62%]" />
      </div>
    );
  }
  if (!text) return null;
  return (
    <div className="flex flex-col items-start gap-1">
      <p ref={ref} className={cn("m-0 text-[14px] leading-[1.45] text-muted-foreground", !open && "max-[900px]:line-clamp-3")}>
        {text}
      </p>
      {(clipped || open) && (
        <button type="button" className="text-[12px] font-semibold text-primary hover:underline min-[901px]:hidden" aria-expanded={open} onClick={() => setOpen((v) => !v)}>
          {open ? "Less" : "More"}
        </button>
      )}
    </div>
  );
}

/** The root, the first top-level unit and its first child are the only parents planned in detail at creation. */
function onFirstBranch(root: PlanNode, parentId: string): boolean {
  if (parentId === root.id) return true;
  const first = root.children?.[0];
  if (!first) return false;
  return parentId === first.id || parentId === first.children?.[0]?.id;
}

function countArrived(root: PlanNode): number {
  let n = 0;
  const visit = (node: PlanNode) => {
    for (const c of node.children ?? []) {
      n += 1;
      visit(c);
    }
  };
  visit(root);
  return n;
}

function countExpected(root: PlanNode, pending: Record<string, PendingSlots>): number {
  return countArrived(root) + Object.values(pending).reduce((sum, s) => sum + s.count, 0);
}

/**
 * A week split into days by hand: its Read table and practice rows become the reservation its days were planned from, an
 * item row a one-item reservation. On an imported plan (`importedHours`, the plan's weekly hours) a week that held rows
 * also states its time from them, as the server planned its days (`splitWeekTime`).
 */
function splitWeek(week: PlanNode, importedHours: number | null): void {
  const held = (week.materials?.length ?? 0) > 0 || (week.practice?.length ?? 0) > 0;
  week.manualSplit = true;
  if (week.materials) {
    week.covers = week.materials.map((r) => ({ id: r.id, note: r.note, chapter: r.chapter, activity: r.activity, tier: r.tier, minutes: r.minutes }));
    delete week.materials;
  }
  if (week.practice) {
    week.practiceCovers = week.practice.map((r) => ({ format: r.format, id: r.id, note: null, task: r.task, minutes: r.minutes, ...(r.itemFrom && r.itemTo ? { itemFrom: r.itemFrom, itemTo: r.itemTo } : {}), ...(r.imported ? { imported: true } : {}) }));
    delete week.practice;
  }
  // Its budget is read before it goes: untimed must reading takes what is left of it.
  if (importedHours !== null && held) week.time = splitWeekTime(week, importedHours);
  week.budgetHours = null;
}

function materialsText(materials: Material[]): string {
  const backbone = materials.find((m) => m.backbone);
  const researched = materials.filter((m) => m.origin === "research").length;
  if (backbone) {
    const by = [backbone.author, backbone.year].filter(Boolean).join(", ");
    const others = materials.length - 1;
    return `Built the plan around ${backbone.title}${by ? ` (${by})` : ""}, with ${others} more material${others === 1 ? "" : "s"} listed on the right. `;
  }
  if (researched > 0) return `No textbook stood out, so units draw on the ${materials.length} materials on the right directly. `;
  return "";
}

/** A message with the plan's problems after it, a blank line between; with none, the message as it is. */
function withProblems(text: string, problems: string[]): string {
  const found = problemsText(problems);
  return found ? `${text}\n\n${found}` : text;
}

function draftedText(root: PlanNode, weeks: number, materials: Material[] = [], split: PlanSplit | null = null): string {
  const tops = root.children ?? [];
  if (tops.length === 0) return "Nothing was drafted. Try again.";
  // An all-reading plan says only that: there is no rest to name.
  const share = (s: PlanSplit) => (s.readingShare >= 100 ? "all of your time" : `about ${s.readingShare}% of your time`);
  // As drafted: a pick with no source was planned as reading.
  const drafted = split && draftedSplit(split, materials);
  const time = drafted ? `I planned ${share(drafted)} for reading${isAllReading(drafted) ? "" : ` and the rest for ${practiceLabelOf(drafted)}`}; change it on the strip if it is off. ` : "";
  const lead = `${materialsText(materials)}${time}`;
  const level = tops[0].level;
  if (level === "day") return `${lead}Drafted ${tops.length} days, one topic each. Ask me why something sits where it does, or tell me what to change.`;
  const first = tops[0];
  const firstKid = first.children?.[0];
  const deeper = firstKid && firstKid.children ? ` and ${labelOf(root, firstKid)} of it into days` : firstKid && firstKid.level === "day" ? " day by day" : firstKid ? " into weeks" : "";
  return `${lead}Drafted ${weeksLabel(weeks)} as ${tops.length} ${level}s and planned ${labelOf(root, first)}${deeper}. Later ${level}s stay as headings until you reach them — they get planned with what you actually learned. Ask why something sits where it does, or tell me what to change.`;
}

const NARROW_QUERY = "(max-width: 900px)";
function subscribeNarrow(onChange: () => void): () => void {
  const mq = window.matchMedia(NARROW_QUERY);
  mq.addEventListener("change", onChange);
  return () => mq.removeEventListener("change", onChange);
}
function getNarrowSnapshot(): boolean {
  return window.matchMedia(NARROW_QUERY).matches;
}
function getNarrowServerSnapshot(): boolean {
  return false;
}

function initialMessages(props: PlanWorkspaceProps): ChatMessage[] {
  if (props.mode === "adjust" && props.initialTree) {
    const root = layout(cloneTree(props.initialTree));
    const lockBefore = props.lockBefore ?? 0;
    const answer = adjustAnswer(root, lockBefore);
    return [
      { id: nextMessageId(), kind: "sys", text: adjustOpening(root, lockBefore) },
      ...(answer ? [{ id: nextMessageId(), kind: "answer" as const, text: answer, streaming: false }] : []),
    ];
  }
  if (props.imported) return importMessages(props.imported);
  return [
    {
      id: nextMessageId(),
      kind: "brief",
      topic: props.topic,
      weeks: props.weeks,
      daysPerWeek: props.daysPerWeek ?? DEFAULT_DAYS_PER_WEEK,
      granularity: props.granularity,
      hoursPerWeek: props.hoursPerWeek,
      focus: props.instructions,
      materials: props.sources,
    },
  ];
}
