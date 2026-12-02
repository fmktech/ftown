# Session file preview

Publish a static site from a directory inside the session working directory.

```sh
ftown sessions preview ./dist
```

For example, a site containing `index.html`, `guide/index.html`, `assets/site.css`, `assets/app.js`, and `images/logo.png` opens on its root index. A link to `guide/` switches the preview to `guide/index.html`. Each page resolves its own asset paths. CSS resolves image, font, and stylesheet references relative to the stylesheet that uses them.

To publish an explicit subset, list the HTML pages and their assets in one command. To show standalone HTML or Markdown, pass the documents alone.

```sh
ftown sessions preview ./index.html ./site.css ./app.js ./logo.png
ftown sessions preview ./design.html ./notes.md
```

Pinch inside an HTML or Markdown preview, or hold Ctrl and scroll, to zoom that page up to 4× while keeping the dashboard at its current scale.

## Updating the preview

The preview selector shows one page at a time. Page and linked asset edits reload the open page, resetting its interactive state. For a coherent update to a file, write a temporary file and rename it into place. Re-register the site to include new or renamed files.

```sh
ftown sessions preview --add ./notes.md
ftown sessions preview --remove guide/index.html
ftown sessions preview --clear
```

Registration replaces the current set by default. Adding a page with an existing selector name replaces that entry in place. Removing the last page clears the preview. Closing the pane keeps the registration and files on disk. The CLI uses `FTOWN_SESSION_ID` by default and accepts `--session-id <id>`. Relative arguments resolve from the CLI's current directory.

## Files and limits

- A preview holds up to 12 HTML (`.html`, `.htm`) or Markdown (`.md`, `.markdown`) pages. Directory entries use site-relative names, so several folders can each have an `index.html`.
- Use a dedicated site directory. The bridge skips hidden entries and `node_modules`, rejects symbolic links, and scans up to 1,024 entries. It accepts up to 64 supported assets totaling 8 MiB per directory. Each packaged page, including embedded asset data, must fit in 8 MiB before compression.
- HTML supports local stylesheets, CSS imports and URLs, classic JavaScript, JS modules with relative imports, and images including responsive `srcset`. Supported image formats include PNG, JPEG, GIF, WebP, SVG, AVIF, and ICO. CSS can load WOFF, WOFF2, TTF, and OTF fonts. Package runtime data into the site when building it. Scripts that fetch files at runtime need a serving environment.
- Markdown supports GFM tables, task lists, fenced code, and embedded data images. Local asset packaging applies to HTML pages.

## Transport and isolation

Use an updated bridge and dashboard for multi-file sites. The bridge packages the selected HTML page and its referenced assets and sends the result through the existing encrypted preview connection. The dashboard verifies its SHA-256 digest after decompression and runs it in an opaque sandboxed iframe. The iframe blocks ordinary external resource loads and fetches. Scripts can still use CPU and navigate their own frame, so choose HTML you intend to run.

The preview conversation belongs to the session. Reply using `ftown sessions preview-reply --message "…"`.
