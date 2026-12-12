// REQ: API-003 — a small behaviour of the Settings pages and the wall displays, kept in one place: a copy that says so.
// It returns state the page reads (`on`); the words stay with the page, which owns the messages.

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
