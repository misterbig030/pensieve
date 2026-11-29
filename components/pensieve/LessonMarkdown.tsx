import { createElement } from "react";
import type { Element } from "hast";
import ReactMarkdown, { type Components, type ExtraProps } from "react-markdown";
import { ANSWERS_FENCE } from "@/lib/schemas/dailyContent";
import { cn } from "@/lib/utils";

/**
 * A lesson's markdown. A fenced block with the info string `answers` (`ANSWERS_FENCE`) holds a recall task's answers as markdown, and
 * shows collapsed under "Answers" so the learner answers from memory first. Raw HTML stays text.
 */
export function LessonMarkdown({ children }: { children: string }) {
  return <ReactMarkdown components={COMPONENTS}>{children}</ReactMarkdown>;
}

/** An element with the lesson's classes, beside any markdown gave it; react-markdown's `node` stays off the page. */
function styled(tag: "h1" | "h2" | "h3" | "h4" | "ul" | "ol" | "a" | "code" | "blockquote", classes: string) {
  return function Styled(given: ExtraProps & { className?: string }) {
    const props = { ...given };
    delete props.node;
    return createElement(tag, { ...props, className: cn(classes, given.className) });
  };
}

// Tailwind's preflight strips heading sizes, list markers and link styling, so each element is styled here.
const HEADING = "pt-1.5 font-heading leading-snug";
const LIST = "space-y-1 pl-5 text-[15px] leading-[1.7] marker:text-muted-foreground [li_&]:mt-1";
const PRE =
  "overflow-x-auto rounded-2xl bg-neutral-900 px-4 py-3.5 font-mono text-[12.5px] leading-[1.6] whitespace-pre-wrap text-neutral-100 [&>code]:bg-transparent [&>code]:p-0 [&>code]:text-[12.5px]";

const COMPONENTS: Components = {
  h1: styled("h1", `${HEADING} text-[22px]`),
  h2: styled("h2", `${HEADING} text-[19px]`),
  h3: styled("h3", `${HEADING} text-[16px]`),
  h4: styled("h4", "pt-1 text-[15px] font-semibold"),
  ul: styled("ul", `list-disc ${LIST}`),
  ol: styled("ol", `list-decimal ${LIST}`),
  a: styled("a", "text-accent-800 underline underline-offset-2"),
  code: styled("code", "rounded-[5px] bg-neutral-100 px-[5px] py-px font-mono text-[13px] break-words"),
  blockquote: styled("blockquote", "border-l-2 border-primary/40 pl-3.5 text-muted-foreground"),
  p: ({ children }) => <p className="text-[15px] leading-[1.7] last:mb-0">{children}</p>,
  pre: ({ node, ...props }) => {
    const answers = answersOf(node);
    if (answers === null) return <pre {...props} className={PRE} />;
    return (
      <details className="rounded-2xl bg-secondary px-4 py-3">
        <summary className="cursor-pointer text-[13px] font-semibold select-none">Answers</summary>
        <div className="mt-3 space-y-4">
          <LessonMarkdown>{answers}</LessonMarkdown>
        </div>
      </details>
    );
  },
};

/** The markdown inside an `answers` fence, or null for any other `pre`. */
function answersOf(pre: Element | undefined): string | null {
  const code = pre?.children[0];
  if (code?.type !== "element" || code.tagName !== "code") return null;
  const classes = code.properties.className;
  if (!Array.isArray(classes) || !classes.some((c) => String(c).toLowerCase() === `language-${ANSWERS_FENCE}`)) return null;
  return code.children.map((c) => (c.type === "text" ? c.value : "")).join("");
}
