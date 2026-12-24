// For work that has to grow with the length of a text and no faster. Code that reads the text
// again and again needs twenty seconds and more for the texts of these tests; a slow machine
// that also measures coverage gets by with two or three.
export const QUICK_MS = 10_000;
export const QUICK_TIMEOUT_MS = 60_000;
