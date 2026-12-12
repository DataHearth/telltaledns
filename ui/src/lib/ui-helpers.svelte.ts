// REQ: API-003, API-006 — small behaviours of the Settings pages and the wall displays, kept in one place: a copy that
// says so, and a button that is off while its request runs. Each returns state the page reads (`on`); the words stay
// with the page, which owns the messages.

/** Writes `text` to the clipboard. False where the page may not (it is neither HTTPS nor localhost): the text stays on the page to copy by hand. */
export async function copyText(text: string): Promise<boolean> {
  try {
    await navigator.clipboard.writeText(text);
    return true;
  } catch {
    return false;
  }
}

/** `on` is true for `ms` after a copy that worked, and never after one that did not. */
export function useCopied(ms = 2000) {
  let on = $state(false);
  let timer: ReturnType<typeof setTimeout> | undefined;
  $effect(() => () => clearTimeout(timer));
  const reset = () => {
    clearTimeout(timer);
    on = false;
  };
  return {
    get on() {
      return on;
    },
    reset,
    async copy(text: string) {
      reset();
      on = await copyText(text);
      if (on) timer = setTimeout(reset, ms);
    },
  };
}

/** `on` is true while the function given to `run` runs; a call while one runs does nothing. */
export function useBusy() {
  let on = $state(false);
  return {
    get on() {
      return on;
    },
    async run(f: () => Promise<unknown>) {
      if (on) return;
      on = true;
      try {
        await f();
      } finally {
        on = false;
      }
    },
  };
}
