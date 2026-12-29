import { expect, it } from "vitest";

it("every way to write a late import is told to the guard in test-setup.ts", () => {
  const loads = [
    () => import("./test-setup"),
    () => import('./test-setup'),
    () => import(`./test-setup`),
    () => import(/* webpackChunkName: "part" */ "./test-setup"),
    () => import(
      // A comment of its own.
      "./test-setup",
    ),
  ];
  for (const load of loads) expect(String(load)).toContain('latePart("src/test-setup.ts"');
});
