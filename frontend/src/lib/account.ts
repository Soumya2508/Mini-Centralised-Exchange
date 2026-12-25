/**
 * Per-tab account selection.
 *
 * sessionStorage, not localStorage, and the difference is the whole point: a
 * sessionStorage entry belongs to ONE tab, so two tabs open on this terminal
 * can act as two different demo users at the same time. With localStorage,
 * selecting an account in one tab would silently change it in every other,
 * which makes a two-party demonstration - the thing this application exists to
 * show - impossible to run.
 *
 * Reads and writes are wrapped: storage throws in some privacy modes, and a
 * terminal that cannot remember a selection should still work.
 */
const KEY = "mcx.account";

export function loadAccount(fallback: string): string {
  try {
    return window.sessionStorage.getItem(KEY) ?? fallback;
  } catch {
    return fallback;
  }
}

export function saveAccount(name: string): void {
  try {
    window.sessionStorage.setItem(KEY, name);
  } catch {
    // Not fatal: the selection simply does not survive a reload.
  }
}
