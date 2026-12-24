import { describe, expect, it } from "vitest";
import { choosePaste, COPY_MAX_CHARS, parseOsc52 } from "./terminal-clipboard";

const b64 = (text: string) => Buffer.from(text, "utf8").toString("base64");
const file = (name: string) => new File(["x"], name, { type: "image/png" });

describe("parseOsc52", () => {
  it("accepts an empty selection and c, and decodes UTF-8", () => {
    expect(parseOsc52(`;${b64("copié ✓ 🙂\nb")}`)).toEqual({ kind: "text", text: "copié ✓ 🙂\nb" });
    expect(parseOsc52(`c;${b64("x")}`)).toEqual({ kind: "text", text: "x" });
  });
  it("ignores read requests, other selections, empty and broken content", () => {
    for (const data of [";?", "c;?", `p;${b64("x")}`, "c;", "", "c", "c;%%%%", "c;YQ=", `c;${Buffer.from([0xff, 0xfe]).toString("base64")}`]) expect(parseOsc52(data), data).toEqual({ kind: "ignored" });
  });
  it("limits the size", () => {
    expect(parseOsc52(`;${b64("a".repeat(COPY_MAX_CHARS))}`).kind).toBe("text");
    expect(parseOsc52(`;${b64("a".repeat(COPY_MAX_CHARS + 1))}`)).toEqual({ kind: "too_large" });
  });
});

describe("choosePaste", () => {
  it("takes the files when there is no text", () => { const a = file("a.png"); expect(choosePaste("", [a])).toEqual({ kind: "files", files: [a] }); });
  it("prefers text over a picture of it", () => expect(choosePaste("cell 1\tcell 2", [file("image.png")])).toEqual({ kind: "text", text: "cell 1\tcell 2" }));
  it("prefers the file when the text is only its name", () => {
    expect(choosePaste("Screenshot é.png", [file("Screenshot e\u0301.png")]).kind).toBe("files");
    expect(choosePaste("a.png\rb.png", [file("a.png"), file("b.png")]).kind).toBe("files");
    expect(choosePaste("a.png and more", [file("a.png")]).kind).toBe("text");
    expect(choosePaste("a.png", [file("a.png"), file("b.png")]).kind).toBe("text");
  });
  it("knows an empty clipboard", () => expect(choosePaste("", [])).toEqual({ kind: "empty" }));
});
