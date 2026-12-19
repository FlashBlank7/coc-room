# PDF book typesetting experiment

This branch contains the reusable TypeScript renderer in
`apps/desktop/src/lib/module-print/`. The player book crosses a strict
whitelist projector, `toPlayerPrintModel(pkg)`. It copies only public session
metadata, public investigator hooks, and public pre-generated character fields.
It never spreads a `ModulePackageV2` and never calls `asModulePackageV1View()`.

## Local real-module evidence

Two V2 modules were read read-only from the seeded desktop SQLite database and
rendered with local Microsoft Edge headless printing. The generated PDFs and
page previews are intentionally outside Git at
`F:/CodexData/tmp/exp-deliverables/pdf-samples/`.

| Local artifact | Pages | Audit |
| --- | ---: | --- |
| `死去的房客-帷幕之后.pdf` | 49 | Keeper book rendered |
| `死去的房客-引子.pdf` | 8 | 0 known private-text hits |
| `通往天国的终幕曲-帷幕之后.pdf` | 82 | Keeper book rendered |
| `通往天国的终幕曲-引子.pdf` | 3 | 0 known private-text hits |

The player audit extracted text with `pypdf` and compared it with known V2
`keeperTruth`, `secretHook`, villain truth, ending epilogue, and hidden
`trueName` values. Both player PDFs had zero matches. Extracted text from all
four PDFs had zero raw `|` characters after the timeline cleaner was applied.
Preview PNGs for pages 1–3 of the first player book and second keeper book were
rendered with `pypdfium2` and remain in the same local directory.

## CSS findings

- Edge honored the vector `@page` A4 rule, running header, footer page counter,
  and warm-paper background without rasterizing the page.
- `break-inside: avoid` kept dossier, callout, handout, and timeline blocks
  together in the inspected pages.
- Timeline rows are emitted as real HTML table cells. Markdown table pipes are
  normalized before insertion, so the extracted PDF text contains no raw pipes.
- The cover uses an ivory background with charcoal text, brass rules, and a
  crimson accent. CJK serif fallbacks are declared before Georgia and a sans
  fallback is used for labels.

## Verification

- `vitest run apps/desktop/src/lib/module-print/index.test.ts --reporter=dot`
  passed 2 tests.
- `pnpm --filter @coc-room/protocol build` completed after reusing the existing
  F-drive dependency tree.
- Desktop TypeScript project checking completed with `tsc -b --pretty false`.
