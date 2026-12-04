import { readFileSync } from "node:fs";
import { join } from "node:path";
import { describe, expect, it } from "vitest";

// iOS Safari: `vh` is the tallest viewport (toolbars hidden), so a
// full-height chat sized in vh runs under the address bar and hides the
// reply box. The chat's height is a plain CSS fallback chain (vh, then svh,
// then dvh: each later line wins where the unit is supported), the reply
// box clears the home indicator, bubbles wrap any long word or URL, the
// text box is 16px or larger (no zoom on focus), and nothing depends on
// `:has()`.
const css = readFileSync(join(__dirname, "../../../../app/globals.css"), "utf8");
const source = (file: string) => readFileSync(join(__dirname, "..", file), "utf8");

function rule(selector: string): string {
  const escaped = selector.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
  const match = css.match(new RegExp(`(^|\\n)${escaped}\\s*\\{([^}]*)\\}`));
  expect(match, `globals.css has no ${selector} rule`).not.toBeNull();
  return match![2];
}

describe("chat view on mobile Safari", () => {
  it("fills the viewport with dvh, falling back to svh and then vh", () => {
    const heights = [...rule(".chat-view-height").matchAll(/(?<![-\w])height:\s*([^;]+);/g)].map((m) => m[1].trim());
    expect(heights).toEqual([
      "calc(100vh - var(--chat-top, 0px))",
      "calc(100svh - var(--chat-top, 0px))",
      "calc(100dvh - var(--chat-top, 0px))",
    ]);
    expect(source("ChatView.tsx")).toContain("chat-view-height");
  });

  it("never squeezes the chat below a usable height (short landscape screens)", () => {
    expect(rule(".chat-view-height")).toMatch(/min-height:\s*22rem;/);
  });

  it("pads the reply box above the home indicator", () => {
    const paddings = [...rule(".chat-safe-bottom").matchAll(/padding-bottom:\s*([^;]+);/g)].map((m) => m[1].trim());
    expect(paddings[0]).toBe("0.75rem");
    expect(paddings[1]).toBe("max(0.75rem, env(safe-area-inset-bottom))");
    expect(source("ChatView.tsx")).toMatch(/className="chat-safe-bottom /);
  });

  it("wraps long words, URLs and emoji inside bubbles, even inside the admin workspace", () => {
    // `.admin-workspace p` sets break-word; this rule must out-rank it.
    const bubble = rule(".chat-view .chat-bubble-body");
    expect(bubble).toMatch(/word-break:\s*break-word;[\s\S]*overflow-wrap:\s*anywhere;/);
    expect(bubble).toMatch(/min-width:\s*0;/);
    expect(source("ChatView.tsx")).toMatch(/className=\{`chat-view /);
    expect(source("ChatView.tsx").match(/chat-bubble-body/g)!.length).toBeGreaterThanOrEqual(4);
  });

  it("lets a tall reply area scroll instead of clipping its controls", () => {
    const footer = source("ChatView.tsx").match(/<div className="(chat-safe-bottom [^"]*)"/);
    expect(footer).not.toBeNull();
    expect(footer![1].split(/\s+/)).toEqual(expect.arrayContaining(["overflow-y-auto", "overscroll-contain"]));
    expect(footer![1]).toMatch(/\bmax-h-\[[^\]]+\]/);
  });

  it("uses a 16px or larger text box", () => {
    const textarea = source("ChatComposer.tsx").match(/<textarea[\s\S]*?className=\{`([^`]*)`/);
    expect(textarea).not.toBeNull();
    expect(textarea![1].split(/\s+/)).toContain("text-base");
    expect(textarea![1]).not.toMatch(/\btext-(xs|sm)\b/);
  });

  it("uses 16px or larger full-width fields in the Inbox's convert and add dialogs", () => {
    const inbox = source("InboxConversationChat.tsx");
    const field = inbox.match(/const fieldClass =\s*"([^"]*)"/);
    expect(field).not.toBeNull();
    expect(field![1].split(/\s+/)).toEqual(expect.arrayContaining(["text-base", "w-full", "min-w-0"]));
    expect(field![1]).not.toMatch(/\btext-(xs|sm)\b/);
    for (const tag of ["input", "select"]) {
      // Each field's own (first) className.
      const classes = [...inbox.matchAll(new RegExp(`<${tag}\\b[\\s\\S]*?className=(\\S+)`, "g"))].map((m) => m[1]);
      expect(classes.length, `no <${tag}>`).toBeGreaterThan(0);
      for (const value of classes) expect(value).toBe("{fieldClass}");
    }
    // The action bar wraps instead of pushing buttons off a narrow screen.
    expect(inbox).toContain("flex-wrap");
  });

  it("sizes the Ticket's Details sheet to the visible viewport on narrow screens only", () => {
    const media = css.match(/@media \(max-width: 79\.99rem\)\s*\{\s*\.ticket-details-sheet\s*\{([^}]*)\}/);
    expect(media, "globals.css has no narrow-screen .ticket-details-sheet rule").not.toBeNull();
    const heights = [...media![1].matchAll(/max-height:\s*([^;]+);/g)].map((m) => m[1].trim());
    expect(heights).toEqual(["85vh", "85svh", "85dvh"]);
    const ticket = source("TicketChat.tsx");
    // The sheet scrolls inside itself, clears the home indicator and locks the page behind it.
    expect(ticket).toMatch(/ticket-details-sheet chat-safe-bottom fixed inset-x-0 bottom-0[^"]*overflow-y-auto overscroll-contain/);
    expect(ticket).toContain("useBodyScrollLock(detailsOpen)");
  });

  it("keeps the Details forms' fields at 16px or larger", () => {
    expect(source("TicketChat.tsx")).toMatch(/className=\{`min-w-0 text-base /);
    for (const file of ["../TicketStatusForm.tsx", "../TicketMetaForm.tsx"]) {
      const form = source(file);
      const fields = [...form.matchAll(/<(?:input|select|textarea)\b[\s\S]*?className="([^"]*)"/g)].map((m) => m[1]);
      expect(fields.length, `no fields in ${file}`).toBeGreaterThan(0);
      for (const classes of fields) expect(classes).not.toMatch(/\btext-(xs|sm)\b/);
    }
  });

  it("uses 16px or larger fields in the Ticket reply box's tools", () => {
    const ticket = source("TicketChat.tsx");
    const inputs = [...ticket.matchAll(/<input\b[\s\S]*?className="([^"]*)"/g)].map((m) => m[1]);
    expect(inputs.length).toBeGreaterThan(0);
    for (const classes of inputs) {
      expect(classes.split(/\s+/)).toContain("text-base");
    }
  });

  it("gives the portal's Ticket chat the same full-height view, inset clear of the page's bottom padding", () => {
    const client = source("ClientTicketChat.tsx");
    expect(client).toMatch(/<ChatView\s[\s\S]*mode="client"/);
    expect(client).toContain('bottomGap="1.5rem"');
    // Not `fullHeight={false}`: the view fills the visible viewport (dvh chain above).
    expect(client).not.toContain("fullHeight={false}");
    // A long Ticket title wraps in the header instead of widening the page.
    const page = readFileSync(join(__dirname, "../../../../app/portal/tickets/[ticketId]/page.tsx"), "utf8");
    expect(page).toMatch(/<h1 className="[^"]*\[overflow-wrap:anywhere\]/);
  });

  it("depends on no :has() selector", () => {
    const chatRules = css.slice(css.indexOf("/* Chat view"));
    expect(chatRules).not.toContain(":has(");
    expect(source("ChatView.tsx")).not.toContain("has-[");
    expect(source("ChatComposer.tsx")).not.toContain("has-[");
    expect(source("TicketChat.tsx")).not.toContain("has-[");
    expect(source("ClientTicketChat.tsx")).not.toContain("has-[");
  });
});
