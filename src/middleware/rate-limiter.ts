export const RATE_LIMIT_DELAY_MS = 550;

export const sleep = (ms: number): Promise<void> =>
  new Promise((r) => setTimeout(r, ms));

// Module-level tracker — only sleep when a prior call was made within the window.
// Without this, the old code slept 550ms before EVERY call including the very first one.
let lastCallAt = 0;

export async function throttle(): Promise<void> {
  const now = Date.now();
  const gap = now - lastCallAt;
  if (gap < RATE_LIMIT_DELAY_MS) await sleep(RATE_LIMIT_DELAY_MS - gap);
  lastCallAt = Date.now();
}
