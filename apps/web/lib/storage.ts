/**
 * Small choices this browser remembers, such as the board or list view of Deals. A browser can refuse
 * to store or hold something unreadable; the page then works without the saved choice.
 */

/** The saved value, or undefined when there is none that can be read. */
export function getData(key: string): unknown {
  try {
    const text = localStorage.getItem(key);
    return text === null ? undefined : JSON.parse(text);
  } catch (error) {
    console.error(`Could not read "${key}" from this browser`, error);
    return undefined;
  }
}

export function setData(key: string, value: unknown): void {
  try {
    localStorage.setItem(key, JSON.stringify(value));
  } catch (error) {
    console.error(`Could not save "${key}" in this browser`, error);
  }
}
