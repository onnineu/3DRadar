let since = 0;
/** Lets the browser draw when loading has kept it busy for a few milliseconds. */
export async function breathe() {
  if (performance.now() - since < 5) return;
  await new Promise((r) => setTimeout(r));
  since = performance.now();
}
