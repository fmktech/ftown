import type { ShellType } from "@/types";

const HARNESS_LABELS = {
  claude: "Claude",
  cursor: "Cursor",
  codex: "Codex",
  shell: "Shell",
  zai: "Z.ai",
  kimi: "Kimi",
  opencode: "OpenCode",
  deepseek: "DeepSeek",
  fireworks: "Fireworks",
  grok: "Grok",
  pi: "Pi",
  omp: "Oh My Pi",
  "kimi-code": "Kimi Code",
  muse: "Muse",
  antigravity: "Antigravity",
} satisfies Record<ShellType, string>;

const HARNESS_COLORS = {
  claude: "var(--harness-claude)",
  cursor: "var(--harness-cursor)",
  codex: "var(--harness-codex)",
  shell: "var(--harness-shell)",
  zai: "var(--harness-zai)",
  kimi: "var(--harness-kimi)",
  opencode: "var(--harness-opencode)",
  deepseek: "var(--harness-deepseek)",
  fireworks: "var(--harness-fireworks)",
  grok: "var(--harness-grok)",
  pi: "var(--harness-pi)",
  omp: "var(--harness-omp)",
  "kimi-code": "var(--harness-kimi-code)",
  muse: "var(--harness-muse)",
  antigravity: "var(--harness-antigravity)",
} satisfies Record<ShellType, string>;

export function harnessLabel(harness?: ShellType): string {
  if (!harness) return "Agent";
  return HARNESS_LABELS[harness];
}

/** The symbol alone, in the colour and size of what is around it. */
export function HarnessGlyph({ harness }: { harness?: ShellType }) {
  // Brand path data is vendored from @lobehub/icons-static-svg 1.94.0 (MIT).
  // https://github.com/lobehub/lobe-icons — kept inline for local-first rendering.
  // Antigravity: 1.107.0 of the same. Oh My Pi: site/public/favicon.svg of https://github.com/can1357/oh-my-pi (MIT). Muse: drawn here, no official one was found.
  switch (harness) {
    case "claude":
      return (
        <svg width="100%" height="100%" viewBox="0 0 24 24" fill="currentColor" fillRule="evenodd" aria-hidden="true">
          <path clipRule="evenodd" d="M20.998 10.949H24v3.102h-3v3.028h-1.487V20H18v-2.921h-1.487V20H15v-2.921H9V20H7.488v-2.921H6V20H4.487v-2.921H3V14.05H0V10.95h3V5h17.998v5.949zM6 10.949h1.488V8.102H6v2.847zm10.51 0H18V8.102h-1.49v2.847z" />
        </svg>
      );
    case "fireworks":
      return (
        <svg width="100%" height="100%" viewBox="0 0 24 24" fill="currentColor" fillRule="evenodd" aria-hidden="true">
          <path clipRule="evenodd" d="M14.8 5l-2.801 6.795L9.195 5H7.397l3.072 7.428a1.64 1.64 0 003.038.002L16.598 5H14.8zm1.196 10.352l5.124-5.244-.699-1.669-5.596 5.739a1.664 1.664 0 00-.343 1.807 1.642 1.642 0 001.516 1.012L16 17l8-.02-.699-1.669-7.303.041h-.002zM2.88 10.104l.699-1.669 5.596 5.739c.468.479.603 1.189.343 1.807a1.643 1.643 0 01-1.516 1.012l-8-.018-.002.002.699-1.669 7.303.042-5.122-5.246z" />
        </svg>
      );
    case "zai":
      return (
        <svg width="100%" height="100%" viewBox="0 0 24 24" fill="currentColor" fillRule="evenodd" aria-hidden="true">
          <path d="M12.105 2L9.927 4.953H.653L2.83 2h9.276zM23.254 19.048L21.078 22h-9.242l2.174-2.952h9.244zM24 2L9.264 22H0L14.736 2H24z" />
        </svg>
      );
    case "cursor":
      return (
        <svg width="100%" height="100%" viewBox="0 0 24 24" fill="currentColor" fillRule="evenodd" aria-hidden="true">
          <path d="M22.106 5.68L12.5.135a.998.998 0 00-.998 0L1.893 5.68a.84.84 0 00-.419.726v11.186c0 .3.16.577.42.727l9.607 5.547a.999.999 0 00.998 0l9.608-5.547a.84.84 0 00.42-.727V6.407a.84.84 0 00-.42-.726zm-.603 1.176L12.228 22.92c-.063.108-.228.064-.228-.061V12.34a.59.59 0 00-.295-.51l-9.11-5.26c-.107-.062-.063-.228.062-.228h18.55c.264 0 .428.286.296.514z" />
        </svg>
      );
    case "codex":
      return (
        <svg width="100%" height="100%" viewBox="0 0 24 24" fill="currentColor" fillRule="evenodd" aria-hidden="true">
          <path clipRule="evenodd" d="M8.086.457a6.105 6.105 0 013.046-.415c1.333.153 2.521.72 3.564 1.7a.117.117 0 00.107.029c1.408-.346 2.762-.224 4.061.366l.063.03.154.076c1.357.703 2.33 1.77 2.918 3.198.278.679.418 1.388.421 2.126a5.655 5.655 0 01-.18 1.631.167.167 0 00.04.155 5.982 5.982 0 011.578 2.891c.385 1.901-.01 3.615-1.183 5.14l-.182.22a6.063 6.063 0 01-2.934 1.851.162.162 0 00-.108.102c-.255.736-.511 1.364-.987 1.992-1.199 1.582-2.962 2.462-4.948 2.451-1.583-.008-2.986-.587-4.21-1.736a.145.145 0 00-.14-.032c-.518.167-1.04.191-1.604.185a5.924 5.924 0 01-2.595-.622 6.058 6.058 0 01-2.146-1.781c-.203-.269-.404-.522-.551-.821a7.74 7.74 0 01-.495-1.283 6.11 6.11 0 01-.017-3.064.166.166 0 00.008-.074.115.115 0 00-.037-.064 5.958 5.958 0 01-1.38-2.202 5.196 5.196 0 01-.333-1.589 6.915 6.915 0 01.188-2.132c.45-1.484 1.309-2.648 2.577-3.493.282-.188.55-.334.802-.438.286-.12.573-.22.861-.304a.129.129 0 00.087-.087A6.016 6.016 0 015.635 2.31C6.315 1.464 7.132.846 8.086.457zm-.804 7.85a.848.848 0 00-1.473.842l1.694 2.965-1.688 2.848a.849.849 0 001.46.864l1.94-3.272a.849.849 0 00.007-.854l-1.94-3.393zm5.446 6.24a.849.849 0 000 1.695h4.848a.849.849 0 000-1.696h-4.848z" />
        </svg>
      );
    case "omp":
      return (
        <svg width="100%" height="100%" viewBox="8.5 11 48 48" fill="currentColor" aria-hidden="true">
          <path d="M10 14h45v9h-9v33h-9V23h-9v22h-9V23h-9z" />
        </svg>
      );
    case "pi":
      return (
        <svg width="100%" height="100%" viewBox="0 0 24 24" fill="currentColor" fillRule="evenodd" aria-hidden="true">
          <path clipRule="evenodd" d="M1 1h16.5v11H12v5.5H6.5V23H1V1zm5.5 5.5V12H12V6.5H6.5z" />
          <path d="M17.5 12H23v11h-5.5V12z" />
        </svg>
      );
    case "shell":
      return <span aria-hidden="true" className="font-mono text-[9px] font-bold leading-none">&gt;_</span>;
    case "opencode":
      return (
        <svg width="100%" height="100%" viewBox="0 0 24 24" fill="currentColor" fillRule="evenodd" aria-hidden="true">
          <path d="M16 6H8v12h8V6zm4 16H4V2h16v20z" />
        </svg>
      );
    case "grok":
      return (
        <svg width="100%" height="100%" viewBox="0 0 24 24" fill="currentColor" fillRule="evenodd" aria-hidden="true">
          <path d="M9.27 15.29l7.978-5.897c.391-.29.95-.177 1.137.272.98 2.369.542 5.215-1.41 7.169-1.951 1.954-4.667 2.382-7.149 1.406l-2.711 1.257c3.889 2.661 8.611 2.003 11.562-.953 2.341-2.344 3.066-5.539 2.388-8.42l.006.007c-.983-4.232.242-5.924 2.75-9.383.06-.082.12-.164.179-.248l-3.301 3.305v-.01L9.267 15.292M7.623 16.723c-2.792-2.67-2.31-6.801.071-9.184 1.761-1.763 4.647-2.483 7.166-1.425l2.705-1.25a7.808 7.808 0 00-1.829-1A8.975 8.975 0 005.984 5.83c-2.533 2.536-3.33 6.436-1.962 9.764 1.022 2.487-.653 4.246-2.34 6.022-.599.63-1.199 1.259-1.682 1.925l7.62-6.815" />
        </svg>
      );
    case "kimi":
    case "kimi-code":
      return (
        <svg width="100%" height="100%" viewBox="0 0 24 24" fill="currentColor" fillRule="evenodd" aria-hidden="true">
          <path d="M21.846 0a1.923 1.923 0 110 3.846H20.15a.226.226 0 01-.227-.226V1.923C19.923.861 20.784 0 21.846 0z" />
          <path d="M11.065 11.199l7.257-7.2c.137-.136.06-.41-.116-.41H14.3a.164.164 0 00-.117.051l-7.82 7.756c-.122.12-.302.013-.302-.179V3.82c0-.127-.083-.23-.185-.23H3.186c-.103 0-.186.103-.186.23V19.77c0 .128.083.23.186.23h2.69c.103 0 .186-.102.186-.23v-3.25c0-.069.025-.135.069-.178l2.424-2.406a.158.158 0 01.205-.023l6.484 4.772a7.677 7.677 0 003.453 1.283c.108.012.2-.095.2-.23v-3.06c0-.117-.07-.212-.164-.227a5.028 5.028 0 01-2.027-.807l-5.613-4.064c-.117-.078-.132-.279-.028-.381z" />
        </svg>
      );
    case "deepseek":
      return (
        <svg width="100%" height="100%" viewBox="0 0 24 24" fill="currentColor" fillRule="evenodd" aria-hidden="true">
          <path d="M23.748 4.482c-.254-.124-.364.113-.512.234-.051.039-.094.09-.137.136-.372.397-.806.657-1.373.626-.829-.046-1.537.214-2.163.848-.133-.782-.575-1.248-1.247-1.548-.352-.156-.708-.311-.955-.65-.172-.241-.219-.51-.305-.774-.055-.16-.11-.323-.293-.35-.2-.031-.278.136-.356.276-.313.572-.434 1.202-.422 1.84.027 1.436.633 2.58 1.838 3.393.137.093.172.187.129.323-.082.28-.18.552-.266.833-.055.179-.137.217-.329.14a5.526 5.526 0 01-1.736-1.18c-.857-.828-1.631-1.742-2.597-2.458a11.365 11.365 0 00-.689-.471c-.985-.957.13-1.743.388-1.836.27-.098.093-.432-.779-.428-.872.004-1.67.295-2.687.684a3.055 3.055 0 01-.465.137 9.597 9.597 0 00-2.883-.102c-1.885.21-3.39 1.102-4.497 2.623C.082 8.606-.231 10.684.152 12.85c.403 2.284 1.569 4.175 3.36 5.653 1.858 1.533 3.997 2.284 6.438 2.14 1.482-.085 3.133-.284 4.994-1.86.47.234.962.327 1.78.397.63.059 1.236-.03 1.705-.128.735-.156.684-.837.419-.961-2.155-1.004-1.682-.595-2.113-.926 1.096-1.296 2.746-2.642 3.392-7.003.05-.347.007-.565 0-.845-.004-.17.035-.237.23-.256a4.173 4.173 0 001.545-.475c1.396-.763 1.96-2.015 2.093-3.517.02-.23-.004-.467-.247-.588zM11.581 18c-2.089-1.642-3.102-2.183-3.52-2.16-.392.024-.321.471-.235.763.09.288.207.486.371.739.114.167.192.416-.113.603-.673.416-1.842-.14-1.897-.167-1.361-.802-2.5-1.86-3.301-3.307-.774-1.393-1.224-2.887-1.298-4.482-.02-.386.093-.522.477-.592a4.696 4.696 0 011.529-.039c2.132.312 3.946 1.265 5.468 2.774.868.86 1.525 1.887 2.202 2.891.72 1.066 1.494 2.082 2.48 2.914.348.292.625.514.891.677-.802.09-2.14.11-3.054-.614zm1-6.44a.306.306 0 01.415-.287.302.302 0 01.2.288.306.306 0 01-.31.307.303.303 0 01-.304-.308zm3.11 1.596c-.2.081-.399.151-.59.16a1.245 1.245 0 01-.798-.254c-.274-.23-.47-.358-.552-.758a1.73 1.73 0 01.016-.588c.07-.327-.008-.537-.239-.727-.187-.156-.426-.199-.688-.199a.559.559 0 01-.254-.078c-.11-.054-.2-.19-.114-.358.028-.054.16-.186.192-.21.356-.202.767-.136 1.146.016.352.144.618.408 1.001.782.391.451.462.576.685.914.176.265.336.537.445.848.067.195-.019.354-.25.452z" />
        </svg>
      );
    case "muse":
      return (
        <svg width="100%" height="100%" viewBox="0 0 24 24" fill="currentColor" fillRule="evenodd" aria-hidden="true">
          <path d="M12 1.5l2.2 7.3 7.3 2.2-7.3 2.2L12 20.5l-2.2-7.3-7.3-2.2 7.3-2.2L12 1.5zM19 15l.9 3.1 3.1.9-3.1.9-.9 3.1-.9-3.1-3.1-.9 3.1-.9.9-3.1z" />
        </svg>
      );
    case "antigravity":
      return (
        <svg width="100%" height="100%" viewBox="0 0 24 24" fill="currentColor" fillRule="evenodd" aria-hidden="true">
          <path d="M21.751 22.607c1.34 1.005 3.35.335 1.508-1.508C17.73 15.74 18.904 1 12.037 1 5.17 1 6.342 15.74.815 21.1c-2.01 2.009.167 2.511 1.507 1.506 5.192-3.517 4.857-9.714 9.715-9.714 4.857 0 4.522 6.197 9.714 9.715z" />
        </svg>
      );
    default:
      return <span aria-hidden="true" className="font-mono text-[10px] font-semibold leading-none">A</span>;
  }
}

interface HarnessIconProps {
  harness?: ShellType;
  size?: number;
  className?: string;
  title?: string;
}

/** Compact, accessible harness mark for sidebar rows. */
export function HarnessIcon({ harness, size = 18, className = "", title }: HarnessIconProps) {
  const label = harnessLabel(harness);
  const color = harness ? HARNESS_COLORS[harness] : "var(--text-muted)";

  return (
    <span
      role="img"
      aria-label={`${label} agent`}
      title={title ?? `${label} agent`}
      className={`inline-flex shrink-0 items-center justify-center ${className}`}
      data-harness-icon={harness ?? "agent"}
      style={{ width: size, height: size, color }}
    >
      <HarnessGlyph harness={harness} />
    </span>
  );
}
