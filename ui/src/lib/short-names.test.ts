import { expect, it } from "vitest";
import { shortNames } from "./short-names";

it("drops the ending that home networks add, unless two names would become the same", () => {
  expect(shortNames(["cedar-tower", "mac-mini.local", "studio.lan"])).toEqual(["cedar-tower", "mac-mini", "studio"]);
  expect(shortNames(["desk.local", "Desk", "desk.lan", "attic.local"])).toEqual(["desk.local", "Desk", "desk.lan", "attic"]);
});

it("shortens a long name in the middle, so that it can stand for no other computer", () => {
  expect(shortNames(["Linda-Berg-QX7PL2M9RD.local"])).toEqual(["Linda-Berg-Q…PL2M9RD"]);
  const names = ["Linda-Berg-QX7PL2M9RD.local", "Linda-Berg-QX7PL2M9RK.local", "build-server-east-1-production", "build-server-west-1-production", "tower"];
  const short = shortNames(names);
  for (const [index, name] of short.entries()) {
    const [head, tail = ""] = name.split("…");
    expect(Array.from(name).length).toBeLessThanOrEqual(20);
    expect(names.filter(full => full.startsWith(head) && full.replace(/\.local$/, "").endsWith(tail) && (name.includes("…") || full === name))).toEqual([names[index]]);
  }
});

it("keeps a long name whole when its beginning and end belong to another computer too", () => {
  const names = ["aaaaaaaaaaaaaaaaaa1aaaaaaaaaaaaaaaaaa", "aaaaaaaaaaaaaaaaaa2aaaaaaaaaaaaaaaaaa"];
  expect(shortNames(names)).toEqual(names);
  expect(shortNames(["a-computer-with-one-long-name", "a-computer-with-one-long-name"])).toEqual(["a-computer-with-one-long-name", "a-computer-with-one-long-name"]);
});

it("never cuts a character in two", () => {
  const [short] = shortNames(["🦊".repeat(30)]);
  expect(short).toBe(`${"🦊".repeat(12)}…${"🦊".repeat(7)}`);
});
