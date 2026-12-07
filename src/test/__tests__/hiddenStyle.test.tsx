// @vitest-environment jsdom
import { describe, expect, it } from "vitest";
import { renderToString } from "react-dom/server";
import { motion } from "motion/react";
import { useReveal } from "@/lib/motionPresets";
import { HIDDEN_OPACITY, HIDDEN_STYLE } from "../hiddenStyle";

function RevealOnMount() {
  const { mount } = useReveal();
  return <motion.div {...mount}>content</motion.div>;
}

describe("hidden-style matchers", () => {
  it("treats Motion's server-rendered reveal start (opacity 0.001) as hidden", () => {
    // Motion 15 writes an `opacity: 0` initial as 0.001 in the server HTML.
    // If this changes, revisit HIDDEN_OPACITY.
    const html = renderToString(<RevealOnMount />);
    expect(html).toMatch(/opacity:0\.001/);
    expect(html).toMatch(HIDDEN_OPACITY);
    expect(html).toMatch(HIDDEN_STYLE);
  });

  it.each(["opacity:0", "opacity: 0", "opacity:0.0", "opacity:0.001", "opacity:0.05;"])(
    "flags %s",
    (style) => {
      expect(style).toMatch(HIDDEN_OPACITY);
    },
  );

  it.each(["opacity:1", "opacity:0.5", "opacity:0.6;", "opacity:0.1", "opacity:10"])(
    "does not flag %s",
    (style) => {
      expect(style).not.toMatch(HIDDEN_OPACITY);
    },
  );

  it("still flags visibility and display hiding", () => {
    expect("visibility:hidden").toMatch(HIDDEN_STYLE);
    expect("display: none").toMatch(HIDDEN_STYLE);
  });
});
