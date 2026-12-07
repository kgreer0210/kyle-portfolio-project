/**
 * Matchers for "this element is hidden in the server HTML", shared by the
 * tests that keep page H1s, the hero and the header visible before
 * hydration.
 *
 * Motion 15 renders an `opacity: 0` start as `opacity:0.001` (so the
 * element can still count as a paint candidate), which is just as invisible.
 * Any opacity below 0.1 counts as hidden; real resting values such as 0.5
 * or 0.6 do not.
 */
export const HIDDEN_OPACITY = /opacity:\s*0(?:\.0\d*)?(?![.\d])/;

export const HIDDEN_STYLE = new RegExp(
  `${HIDDEN_OPACITY.source}|visibility:\\s*hidden|display:\\s*none`,
);
