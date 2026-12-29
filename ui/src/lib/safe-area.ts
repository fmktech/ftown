/** What the clock, the camera and the round corners of a phone cover, in px: globals.css has it in variables. 0 in a browser with bars of its own. */
export function safeArea(): { top: number; right: number; bottom: number; left: number } {
  const style = getComputedStyle(document.documentElement), read = (side: string) => Number.parseFloat(style.getPropertyValue(`--safe-${side}`)) || 0;
  return { top: read("top"), right: read("right"), bottom: read("bottom"), left: read("left") };
}
