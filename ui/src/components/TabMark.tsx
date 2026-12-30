/** What came behind a tab while something else was in front: a number for what waits, a dot for a new preview. */
export const TabMark = ({ count }: { count?: number }) => <span aria-hidden="true" className={count ? "mobile-tab-inbox-badge" : "mobile-tab-dot"}>{count}</span>;
/** The same in words, the tab's description: a screen reader reads it after the name. */
export const TabWords = ({ id, words }: { id: string; words: string }) => <span id={id} hidden>{words}</span>;
