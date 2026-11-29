import { describe, expect, it } from "vitest";
import { createElement } from "react";
import { renderToStaticMarkup } from "react-dom/server";
import { LessonMarkdown } from "./LessonMarkdown";

const render = (markdown: string) => renderToStaticMarkup(createElement(LessonMarkdown, null, markdown));
/** The first opening tag of `name`, so a test can look at its attributes in any order. */
const opening = (html: string, name: string) => html.match(new RegExp(`<${name}\\b[^>]*>`))?.[0] ?? "";

describe("LessonMarkdown", () => {
  it("shows an answers fence as a collapsed Answers block, its body rendered as markdown", () => {
    const html = render(["1. What does a KV cache store?", "", "```answers", "1. The **keys and values** of past tokens.", "```"].join("\n"));
    expect(html).toContain("<details");
    expect(html).not.toContain("<details open");
    expect(html).toMatch(/<summary[^>]*>Answers<\/summary>/);
    expect(html).toContain("<strong>keys and values</strong>");
    expect(html).not.toContain("<pre");
  });

  it("matches the answers fence in any case", () => {
    const html = render(["```Answers", "1. Keys and values.", "```"].join("\n"));
    expect(html).toMatch(/<summary[^>]*>Answers<\/summary>/);
    expect(html).not.toContain("<pre");
  });

  it("leaves other code fences, and the word inline, as code", () => {
    const python = render("```python\nprint('hi')\n```");
    expect(opening(python, "code")).toContain("language-python");
    expect(python).toContain("print(&#x27;hi&#x27;)");
    for (const html of [python, render("```\nplain\n```")]) expect(html).toContain("<pre");
    for (const html of [python, render("```\nplain\n```"), render("- Use `answers` inline.")]) expect(html).not.toContain("<details");
  });

  // Tailwind's preflight strips heading sizes, list markers and link styling, so an element with no class of its own
  // reads as plain body text.
  it("keeps headings distinct from body text", () => {
    const html = render("# One\n\n## Two\n\n### Three\n\n#### Four");
    for (const name of ["h1", "h2", "h3"]) expect(opening(html, name)).toMatch(/\bfont-heading\b/);
    expect(opening(html, "h4")).toMatch(/\bfont-semibold\b/);
  });

  it("shows bullets and numbers, a numbered list keeping where it starts", () => {
    const html = render("- one\n\nBetween.\n\n3. three\n4. four");
    expect(opening(html, "ul")).toMatch(/\blist-disc\b/);
    expect(opening(html, "ol")).toMatch(/\blist-decimal\b/);
    expect(opening(html, "ol")).toContain('start="3"');
  });

  it("marks links, code and quotes", () => {
    const html = render("A [link](https://example.com) and `code`.\n\n> quoted");
    expect(opening(html, "a")).toContain('href="https://example.com"');
    expect(opening(html, "a")).toMatch(/\bunderline\b/);
    expect(opening(html, "code")).toMatch(/\bfont-mono\b/);
    expect(opening(html, "blockquote")).toMatch(/\bborder-l-2\b/);
  });

  it("keeps raw HTML as text", () => {
    expect(render("<details><summary>Answers</summary>x</details>")).not.toContain("<details");
  });
});
