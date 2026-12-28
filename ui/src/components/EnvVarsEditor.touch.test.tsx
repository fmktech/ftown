// @vitest-environment jsdom
import { readFileSync } from "node:fs";
import { cleanup, fireEvent, render, screen } from "@testing-library/react";
import { afterEach, describe, expect, it, vi } from "vitest";
import EnvVarsEditor from "./EnvVarsEditor";

afterEach(cleanup);
const css = readFileSync("src/app/globals.css", "utf8");
const big = (name: string | RegExp) => expect(screen.getByRole("button", { name }).classList.contains("touch-size"), String(name)).toBe(true);

it("a button for a finger is at least 44 px in both directions, on phones and touch screens only", () => {
  const block = css.split("@media (max-width: 767px), (pointer: coarse) {").find(part => part.includes(".touch-size"));
  expect(block).toMatch(/\.touch-size \{ min-width: 44px; min-height: 44px; \}/);
  expect(css.match(/\.touch-size \{/g)).toHaveLength(1);
});

describe("environment variables", () => {
  it("Remove is hidden until the pointer is on its row only where there is a pointer, and removes the variable", () => {
    const change = vi.fn();
    render(<EnvVarsEditor value={{ FIRST_API_KEY: "one", SECOND: "two" }} onChange={change} />);
    if (!screen.queryByRole("button", { name: "Remove FIRST_API_KEY" })) fireEvent.click(screen.getByRole("button", { name: /Environment Variables/ }));
    const remove = screen.getByRole("button", { name: "Remove FIRST_API_KEY" });
    expect(remove.className).not.toMatch(/opacity-\d/);
    expect(css).toMatch(/@media \(min-width: 768px\) and \(hover: hover\) and \(pointer: fine\) \{\s*\.env-row:not\(:hover, :focus-within\) \.env-remove \{ opacity: 0; \}/);
    big("Remove FIRST_API_KEY"); expect(screen.getAllByRole("button", { name: "Reveal value" }).every(eye => eye.classList.contains("touch-size"))).toBe(true); big("Add");
    fireEvent.click(remove); expect(change).toHaveBeenCalledWith({ SECOND: "two" });
  });
});
