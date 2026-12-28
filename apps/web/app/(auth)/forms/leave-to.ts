/** Full page load, for addresses the web app does not serve itself (core's, or the assistant's). */
export function leaveTo(url: string): void {
  window.location.href = url;
}
