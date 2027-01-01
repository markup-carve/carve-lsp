# carve-lsp

Language server (LSP) for [Carve](https://markup-carve.github.io/carve/) markup documents.
Provides editor intelligence for `.crv` files via the
[Language Server Protocol](https://microsoft.github.io/language-server-protocol/).

## Carve 0.2

This release serves Carve 0.2. Every engine call goes through the 0.2 API
(`@markup-carve/carve`). What an editor user notices:

- Diagnostics use the 0.2 lint catalog. Renamed rules keep their meaning under
  the new id, for example `duplicate-id` (was `duplicate-heading-id`).
- The 0.1 migration findings (`deprecated-bare-underline`,
  `deprecated-continuation-marker`, `deprecated-cell-alignment`,
  `thematic-break-spelling` and the rest of the engine's upgrade rules) are
  upgrade help and stay off until the `lint.upgrade` setting is on. A `+` line
  is text in 0.2, so the "Escape the `+`" quick fix is gone.
- Opt-in 0.2 rules, such as `djot-plus-bullet`, stay off until the `severities`
  setting names them. Since engine 0.2.3 the style rules are opt-in too:
  `block-opener-overindented`, `fence-closer-indented`,
  `figure-group-single-panel`, `heading-marker-mixed`,
  `list-item-block-overindented`, `plus-attach`,
  `slash-emphasis-across-lines` and `table-column-arity`. The server's own
  check for a positional table attribute with more entries than columns reports
  under `table-column-arity` and follows the same switch. See
  [Turning on style rules](#turning-on-style-rules).
- Shapes 0.2 reads differently are followed as the engine reads them: a
  definition inside a quote is text, a tilde run opens no code fence, a GFM
  separator row is an ordinary table row, and an id in two included files is a
  duplicate rather than renamed. `spec/0.2/UPGRADING.md` in the Carve
  repository lists every change.
- *Export as Markdown* writes through the `markdown` writer that the engine's
  `@markup-carve/carve/export` entry registers.
- `carve.showAst` returns the 0.2 tree. Its positions count UTF-8 bytes in
  `startOffset` and `endOffset` and code points in columns.
- The `semantic-span` extension colors its span names and reaches lint through
  the engine's `semanticSpan` extension, so `samp`, `var`, `cite` and `dfn`
  outside a span report `semantic-attribute-outside-span`.

Include expansion goes through the engine's `includes` option, region
selection through `includeRegion`. The migration quick fixes and *Fix all Carve
migration collisions* apply the rewrites of `carve lint --fix` through the
engine's `fixEdits` and `fix`.

## Install

Requires Node.js 20.19 or later.

```bash
npm install -g @markup-carve/carve-lsp
```

Or run without installing:

```bash
npx @markup-carve/carve-lsp --stdio
```

The server communicates over **stdio** (`--stdio` flag).

## Supported capabilities

| Capability | Details |
|---|---|
| Diagnostics | Push, document-pull, and workspace-pull diagnostics for syntax, migration hazards, silent failures, include failures, table metadata, dead references, duplicate declarations, and snippet expansion findings |
| Symbols | Nested document outline (headings, composite figures, snippet definitions) plus queryable workspace symbols, including included files |
| Hover | Markup, cross-reference, include, citation, table alignment and span explanations, and a snippet use's value |
| Completion | Container kinds (admonitions, placement markers, extension containers), code fence languages, attributes, semantic spans, citations, references, heading titles as `[Heading][]` links, workspace anchors, snippet names, and contained include paths, sections and options |
| Navigation | Document links, go-to-definition, highlights, and references for anchors, captions, footnotes, citations, link labels, and snippets |
| Rename | Namespace-aware rename: anchors, captions, citation keys and snippet names across the workspace, footnote and link labels within their document; generated heading ids become explicit when renamed; a name that would redirect or break a reference is declined |
| Code actions | Migration and lint quick-fixes, table marker repair, table conversion, table editing, creation of missing definitions, export to Markdown or HTML, and the Carve 0.1 to 0.2 upgrade (`source.upgrade`) |
| Code lens | Reference counts for anchors, captions, citations, footnotes, link labels, and snippet definitions |
| Selection and folding | Syntax-aware selection expansion and folding, with tolerant fallbacks during incomplete edits |
| Formatting | Conservative document/range formatting, on-type continuation (see below), or explicit migration formatting |
| Semantic tokens | Full, ranged, and delta token updates, read from the carve-grammars TextMate grammar, so the server and an editor using that grammar color a line the same way; the document tree adds the attribute keys a block consumes, the semantic span names, and snippet markers and uses |
| Inlay hints | Generated heading ids, colon-fence closers, and a `list item` / `task` hint after a bare list marker on the line being edited (configurable) |
| Commands | Preview/AST output, list indent/outdent (`carve.listIndent`), the 0.1 to 0.2 upgrade (`carve.upgrade`), workspace graph, backlinks, generated navigation, and transitive rebuild impact |
| File inclusion | Resolves `{{ path }}` directives, watches dependencies, and reports failures as diagnostics - **off by default**, see below |

### Table code actions

Use **Align table** to line up pipe table cells. **Convert to pipe table** changes CSV or TSV tables, and **Convert to CSV table** changes plain pipe tables. Conversion is offered only when it preserves rendered HTML, every cell's text and every comment.

With the caret in a pipe table, these actions edit the table and re-align it the way `carve fmt --align-tables` does:

| Action | Effect |
|---|---|
| **Insert table row above** / **below** | Adds an empty row. A row added inside the head gets header cells. |
| **Insert table column left** / **right** | Adds an empty column, with a header cell in each head row. |
| **Delete table row** / **column** | Removes the row or column under the caret. Not offered for the last one. |
| **Move table row up** / **down** | Swaps the row with its neighbor. Head rows and body rows do not move across the head boundary. |
| **Move table column left** / **right** | Swaps the column with its neighbor, alignment marks included. |
| **Align table column left** / **center** / **right** | Writes `\|={<}`, `\|={~}` or `\|={>}` on the column's cell in the last head row. Needs a head row. |
| **Sort table rows by column (ascending)** / **(descending)** | Sorts the body rows by the column's text, numbers by value. The head stays on top. |

The actions are not offered for a table inside a block quote or list item, a table with continuation rows, span marks, comment lines, rows of different lengths or a GFM separator row, or a table with an attribute that counts rows or columns (`header-rows`, `footer-rows`, `body-rows`, `aligns`, `widths` and the like). An action whose result would change the head, a cell it does not edit, or how the cells split is not offered. Clients that support `codeAction/resolve` for `edit` get the edit when they apply the action; other clients get the actions only for tables of up to 400 cells and about 16,000 characters once aligned, since every action formats the table. A column with a cross-reference, snippet, symbol, footnote reference, raw inline or unresolved reference is not sorted, since its shown text depends on the rest of the document.

### Lint quick fixes

| Finding | Quick fix |
|---|---|
| `blockquote-marker-without-space` | Insert the space after `>` |
| `table-marker-run-padding` | Insert the space that ends a table cell's marker run |
| `deprecated-cell-alignment` | Rewrite a 0.1.13 alignment prefix in the braced spelling, `\|=>` as `\|={>}` (upgrade mode only, see `lint.upgrade`) |
| `colon-fence-length-mismatch` | Resize the colon run, or keep it as literal text |
| `unresolved-footnote`, `unresolved-reference-link` | Append the missing definition |
| `list-marker-below-content-column` | Indent the marker to the deeper list's column, or outdent it to the outer list's column |
| `description-separator-below-content-column` | Indent the separator to continue the definition list |
| `consumed-key-near-miss` | Replace the misspelled key with the one the engine suggests |

Workspace navigation is backed by a versioned `.crv` index. The initial scan
ignores `.git` and `node_modules` and is bounded at 10,000 files / 64 MiB;
open buffers replace their disk snapshot and closing a buffer restores it.
The same index exposes `carve.workspaceGraph`, `carve.backlinks`,
`carve.generatedNavigation`, and `carve.rebuildImpact` through
`workspace/executeCommand`. The graph includes semantic references, citation
usage, document links, includes, and local asset dependencies; unresolved edges
are reported separately for migration and build tooling. A link or image counts
whether its destination is written inline or in the definition its label names.
An image resolves when its file is on disk.

`carve.workspaceGraph` returns `{ documents, edges, unresolved }`.
Each edge in either list and each result of `carve.backlinks` has
`{ kind, from, to, key, range }`. Open the `from` URI at `range` to navigate
to the first use of that edge. The LSP range uses zero-based lines and UTF-16
characters with an exclusive end. It selects the indexed reference or citation
key, or the full link, image, or include directive. Repeated uses with
the same kind, source, target, and key share one edge. An unresolved edge has
`to: null` and still carries its source range.

## On-type continuation

The server answers `textDocument/onTypeFormatting` for Enter. VS Code sends
it only with `editor.formatOnType` on.

| Line before Enter | Result |
|---|---|
| `- item`, `* item` | next line starts with the same bullet |
| `1. item`, `a) item`, `ii. item`, `. item` | next marker in the same style: `2. `, `b) `, `iii. `, `. ` |
| `- [x] item`, `1. [x] item` | `- [ ] `, `2. [ ] ` |
| `-{.c} item`, `1.{.c} item` | a plain next marker: `- `, `2. ` (attributes are not copied) |
| `- `, `2. `, `- [ ] `, `2. [ ] ` (marker only) | the marker is removed and the list ends |
| `> - item`, `[^a]: - item`, `: - item` | the next marker after the container prefix: `> - `, `  - `, `  - ` |
| `> - ` (marker only, in a quote) | the line becomes `>` and the next line starts with `> ` |
| `:: term`, `: definition` | the next definition: `: `, keeping the separator width (`:   def` continues as `:   `) |
| `: ` (marker only, in a description list) | the marker is removed and the list ends |
| `> quote`, `\| cell` | the matching prefix |
| `> ` (quote prefix only) | one quote level is dropped: `> ` becomes an empty line, `> > ` becomes `>` with `> ` on the next line |
| `::: note`, ```` ```js ```` | the matching closer below the cursor, unless the block is already closed |

The new marker keeps the indent and, where the marker's width allows, the
content column of the previous item (`9.  item` continues as `10. `, `iii. item`
as `iv.  `). An uppercase letter or roman marker with a dot always gets two spaces. Lists
inside quotes, divs, footnote bodies and descriptions continue too, including
nested combinations such as `> > - a` or a quote inside a list item; the quote
prefix and the marker arrive as one edit. Ending a quoted list leaves a blank
`>` line, so the quote stays open for the next paragraph. A line
starting with `+` (the continuation marker), `(1)`, and list lines inside code
or raw blocks are not continued. A lone `-` without a separator is left alone,
since it may be prose.

Closers are inserted only for an opener that has none yet, so Enter on the
opener of a closed container or code block adds nothing. A fence line that
closes a block, or one inside a code block, gets no closer; a code fence
inside a quote or list item continues with its container prefix instead. A
browser host that removes a content-less marker on Backspace, or hides it from
a preview, can test the text after the quote prefix and indent with the
exported `BARE_CONTINUATION_MARKER`.

## Completion

| Typed | Offered |
|---|---|
| `::: ` | admonition kinds, `figure`, the placement markers (`toc`, `footnotes`, `references`, `bibliography`, `glossary`, `index`), the extension containers (`details`, `spoiler`, `tabs`, `tab`, `list-table`, `code-group`), and the symbol forms `>`, `\|`, `\` before a word is started |
| ```` ``` ```` | common code languages, `math`, `mermaid`, `svg`, and the raw formats `=html`, `=latex` (not inside a code block) |
| `[` and at least one character | headings whose text starts with it, inserted as a collapsed reference `[Heading][]` |
| `{{ ` | include paths, sections and options (with file inclusion on); never attributes |
| `{{ $` | snippet names defined in the document and, with file inclusion on, in its included files; the value is the detail |

The heading list stays empty until the text after `[` matches a heading, so
ordinary link text and bracketed prose get no popup. A heading is left out
when `[Heading][]` would not reach it: a link definition uses the same label, or
its text would read as markup. Symbols, notes and comments in a heading are no
part of the label: `# Done :tada:` is offered as `Done`. `![`, `[[`, `\[`, `[^`
and `[@` are left to their own completions.

## Snippets

A snippet definition `{$name}: value` and its uses, `{{ $name }}` inside a
sentence or alone on a line, are read from the engine's tree:

- Go to definition on a use jumps to the definition that wins, the first one
  of the name. With file inclusion on, that can be a definition an included
  file contributes.
- Find references and rename work from the definition or from any use, across
  the workspace. A new name follows the snippet-name rules (an ASCII letter,
  digit or `_`, then letters, digits, `_` and `-`); a typed `$` is dropped.
  A name another definition holds in this file, or in one that includes
  connect with it, is declined.
- Diagnostics are the engine's own: `duplicate-snippet` and `unused-snippet`
  from lint, and `snippet-unresolved`, `snippet-cycle`, `snippet-depth` and
  `snippet-node-budget` from the expansion. The server adds none of its own.
- Completion after `{{ $` offers every snippet name, each once, with its value
  as the detail.
- Hover on a use shows the value of the definition that wins as Carve source,
  or the engine's message when the use is not expanded.
- Each definition is an outline entry `$name` under its section.
- Semantic tokens color the braces and `:` of a marker and the braces of a use
  as `operator` and the name as `variable` (with `declaration` on the marker),
  because the carve-grammars grammar has no snippet scope yet.

A snippet name is never an id, so `</#name>` does not reach a snippet.

## Upgrade from Carve 0.1

*Upgrade to Carve 0.2* (kind `source.upgrade`) rewrites a Carve 0.1 document
with the engine's upgrade tool (`upgrade` from `@markup-carve/carve/upgrade`)
and applies the changes as one edit. It is listed among the source actions
when the upgrade would change the document; a request without `only`, such as
a cursor move, does not run the upgrade. The `carve.upgrade` command does the
same for a host that binds it to a menu entry:

```json
{ "command": "carve.upgrade", "arguments": ["file:///notes.crv"] }
```

It returns `{ applied, check, records }`, the engine's check and upgrade
records.

- What the upgrade cannot decide for you (a `report` entry such as a tab
  without a title, or an `unverified explanation`) is not applied; the action
  title counts those places and a message lists them by line after the edit.
- When the engine's self-check finds that 0.2 would render the document
  differently (`check: mismatch`), nothing is applied: the action is shown
  disabled with the reason where the client supports that, and the command
  shows the lines to rewrite by hand.
- The input is read as Carve 0.1. Running the upgrade on text that already
  uses 0.2-only syntax, such as `= Heading`, escapes it.

## List indent and outdent

Hosts indent a line by a fixed amount, but Carve nests a list item only when
its marker reaches the content column of the item above (`1. a` needs three
spaces before `- b`, `10. a` needs four). The `carve.listIndent` command does
it the Carve way, for a host to bind to Tab and Shift+Tab:

```json
{ "command": "carve.listIndent", "arguments": [{ "uri": "file:///notes.crv", "line": 4, "direction": "indent" }] }
```

- `indent` nests the item under its previous sibling, at that sibling's
  content column. `outdent` moves it to its parent's level.
- The item's continuation lines and children move with it. A standalone `+` and
  the block it attaches stay at column zero, where Carve reads them.
- A bullet keeps its character. An ordered item that starts a child list
  restarts at the style's first ordinal (`1.`, `a.`, `i.`); joining an existing
  child list, or outdenting into an ordered parent list, takes the next ordinal.
  A list that repeats one number, such as `1.` everywhere, keeps doing so.
- Siblings below an outdented item become its children. They move to its content
  column, and ordered ones count from the start again.
- Every item, its text and its code stay as they are, and items that do not
  move keep their level. When no move does that, there is no edit, for example
  when a tab in a code block would take up the shift.
- For a selection, send `"lines": [4, 5, 6]` instead of `"line"`. The selected
  items move as a group: siblings land at the same level and number on from each
  other. The result has one answer per line, in that order. Apply all of them as
  one edit: their ranges refer to the document as sent and never overlap. An
  answer is `null` when the item cannot move, or moves with its selected parent.
  All are `null` when a list they join has no further letter, as after `z.`.
- It works on a content-less marker (`- ` right after Enter) and inside quotes,
  divs, footnote bodies and descriptions. Each edit is checked against the
  parser: the item must reparse at the intended depth.

The result is the `TextEdit[]` for that document, which the host applies
(as one undo step when several lines move), or `null` when there is nothing to
do: the first item of a list has nothing to nest under, a top-level item cannot
be outdented, or the line is not a list item. On `null` the host should run its
own Tab.

Clients without a Tab binding get the same edits as the **Nest list item** and
**Un-nest list item** refactor code actions on a list item line. Each is offered
only when `carve.listIndent` would return edits for that direction.

## Language settings

Clients can send these under `carve` in initialization options or
`workspace/didChangeConfiguration`. The server also reads the first
`.carverc.json` in the workspace roots and watches it for changes. Settings
merge key by key: a key the client sends wins, a key it leaves out comes from
`.carverc.json`, and anything set in neither uses the default. Object
settings (`format`, `lint`, `render`, `severities`, `inlayHints`) merge one level deeper, so a
client severity for one code keeps the project severities for the others.

| Setting | Default | Meaning |
|---|---|---|
| `platforms` | `[]` | Extra platform lint profiles. Currently supports `"github"`. |
| `extensions` | `[]` | Enabled extension names. `"semantic-span"` colors `samp`, `var`, `cite`, and `dfn` as keywords in span attributes. It also turns on the lint rules for those attributes, such as `semantic-attribute-outside-span`. |
| `inlayHints` | `true` | Show inlay hints: generated heading identifiers, colon-fence closers, and the bare list marker hint. `false` turns all of them off; an object such as `{ "bareListMarkers": false }` keeps the others and turns that one off. |
| `exportActions` | `true` | Offer the *Export as Markdown* and *Export as HTML* source actions, plus *Export as PDF* when the client opts in to its server command. Editors with their own export commands can turn this off. |
| `formatter` | `"conservative"` | Use whitespace-only conservative formatting; `"migration"` opts into canonical whole-document conversion. |
| `format.alignTables` | `false` | Align table cells in document, range, and on-type formatting. The *Align table* action works without this setting. |
| `lint.upgrade` | `false` | Lint upgrade mode: run the 0.1 migration rules (`deprecated-*`, `thematic-break-spelling` and the other upgrade rules) and offer their quick fixes. Turn it on while moving a 0.1 document to 0.2. A document whose line-1 frontmatter declares Carve 0.1 gets these findings without it. |
| `render.headingShift` | `0` | Move every heading of the HTML preview and of the HTML and Markdown exports down by this many levels, `0` to `5` (the engine's `headingShift` render option). Use it when the page around the document has its own title. Any other value counts as `0`. It is not an include parameter: an include's own `@shift` still applies first, and the two add. |
| `severities` | `{}` | Override a diagnostic code with `"error"`, `"warning"`, `"information"`, `"hint"`, or `"off"`. Any value but `"off"` also turns an opt-in 0.2 rule on, and `"off"` turns a rule off in the engine. |

When table alignment is enabled, the selected table uses canonical Carve cell spelling before padding. Other source remains in the conservative formatter's form.

Example `.carverc.json`:

```json
{
  "carve": {
    "platforms": ["github"],
    "extensions": ["semantic-span"],
    "inlayHints": { "bareListMarkers": true },
    "formatter": "conservative",
    "format": { "alignTables": true },
    "lint": { "upgrade": false },
    "render": { "headingShift": 1 },
    "severities": { "table-width-total": "error" }
  }
}
```

### Turning on style rules

Give a style rule a severity in `severities` to run it; `"off"` keeps it off.
This `.carverc.json` reports mixed heading markers and table attributes that
do not fit the column count as warnings:

```json
{
  "carve": {
    "severities": {
      "heading-marker-mixed": "warning",
      "table-column-arity": "warning"
    }
  }
}
```

With it, `{aligns="left,right,center"}` above a two-column table gets a
`table-column-arity` warning on the attribute. Without it, the table gets none.

### Bare list marker hint

A list marker with no content after it (`- `, `2. `, `- [ ] `) is paragraph
text, not an empty list item. While a new item is being typed, the server shows
`list item` (or `task` for `- [ ] `) as an inlay hint after the marker. The
hint appears only on the line the last edit touched, and only when the marker
belongs to a list (it is lazy text of an item, or would continue a list once
content lands, also inside a quote, div, footnote or description), so a lone
`- ` in prose is never hinted
and the hint goes away once the author edits elsewhere. Turn it off on its own
with `"inlayHints": { "bareListMarkers": false }`.

## File inclusion

Carve's `{{ path }}` directive is a processor-level feature (PART 9 §19 of the
grammar), not part of the parser. This server resolves it so that the thin
editor clients - `helix-carve`, `emacs-carve`, `vim-carve`, `zed-carve`,
`sublime-carve` - get inclusion support without each implementing it.

Resolution reads files from disk, so it is **opt-in and off by default**. The
server enables it only when it is asked to, and only inside a containment root.

### Include settings

Pass these under `carve.includes`, either in `initializationOptions` at
initialize time or through `workspace/didChangeConfiguration`. Changing them
re-publishes diagnostics for every open document.

| Setting | Default | Meaning |
|---|---|---|
| `enabled` | `"auto"` | `"auto"` enables inclusion only for a workspace the client reports as trusted; `"on"` always; `"off"` never. A client that reports no trust gets inclusion off. |
| `includeRoot` | workspace root | Containment root override. A relative path is resolved against the document's workspace folder; one that leaves that folder or names no directory there turns includes off for the documents of that folder, with a warning in the log, until the directory exists. The server watches for that, in clients that support file watching, and keeps the first directory it finds: a link put in its place later turns includes off. A blank value counts as not set. With no workspace, the document's own directory is used - never the server's working directory. Setting it also makes the preview expand includes, see below. |
| `allowAbsolute` | `false` | Allow absolute include paths. They still have to canonicalize inside the root. |
| `allowedRemoteHosts` | `[]` | Hosts a remote include may name. This server has no fetcher, so a remote target is refused either way; the list exists so the gate is explicit. |
| `maxDepth` | `16` | Maximum transitive include depth. 16 is also the highest value. |
| `maxBytes` | `8388608` | Total byte budget (8 MiB) across the whole include graph, charged per occurrence. The default is also the highest value. |
| `maxResolverCalls` | `1000` | Resolver calls one walk may make. 1000 is also the highest value: one expansion tests at most 1,000 includes, refused ones included, and reports every further one as `include-budget`. Bounds the work the byte budget cannot: a target is resolved before its size is known, and a target that fails to resolve is never charged. |

A `maxDepth`, `maxBytes` or `maxResolverCalls` above the highest value counts as the highest value. A limit that is
negative or not a whole number is ignored, and the default applies. Both cases write a warning to
the log.

Client trust is read from `initializationOptions.workspaceTrusted`.

```json
{
  "carve": {
    "includes": {
      "enabled": "auto",
      "maxDepth": 8
    }
  },
  "workspaceTrusted": true
}
```

### What is enforced

Every target has to canonicalize (symlinks resolved) to a file inside the
containment root. A symlink pointing out of the root, a `..` path that leaves
it, and an absolute path outside it are all refused. A `..` path whose real
target stays inside the root is fine - a chapter reaching a shared glossary is
ordinary layout. Remote URLs are never fetched. Recursion depth and total
expanded bytes are both bounded, so a file that includes another many times
cannot amplify without limit.

A target that is simply missing produces an `include-not-found` diagnostic on
the directive, and a resolver that fails produces `include-unreadable`. A
target that was REFUSED produces `include-denied` instead, and
says which policy refused it - outside the include root, an absolute path, or a
remote URL - because being told a file "could not be resolved" when it is
sitting right there sends an author looking for a typo that is not there. A
target that is not a regular file reports `include-non-text`. In every case the
directive stays literal.

Lint findings inside included files appear on their directive, with the child
file and line named in the message.

The distinction discloses nothing about the machine: a path outside the root is
refused identically whether or not it exists, and the absolute and remote
refusals are decided from the spelling the author wrote, before any path is
joined. The resolver's own error text is still never published.

A directive can select part of the child, and the selection is checked too. A
section the child does not declare reports `include-section`, a line range
starting past its end reports `include-lines-out-of-range`, and naming both a
section and a line range reports `include-selection-conflict` without reading
anything. A child that pulls in its own includes is exempt from the section
check, because the missing heading may legitimately arrive through it.

The server watches every legal include target, including a missing target that
may be created later. A child change invalidates its cached source and parsed
tree, then revalidates every open document that includes it. Go to definition
on a directive opens the resolved child - on the selected section, or on the
first line of the selected range, rather than at the top of the file - and
child headings appear in the including document's symbol result with locations
in the child file. All three features use the same contained resolver as
diagnostics; refused paths are never registered as watchers or navigation
targets.

The `carve.previewHtml` command renders the expanded document only when
`includeRoot` is set. It reads children through the same resolver and under the
same limits as diagnostics, so a refused or over-budget directive stays literal
in the preview. Without `includeRoot` the preview renders the source as
written, with every directive literal.

The source actions *Export as Markdown* and *Export as HTML*, plus *Export as PDF*
when enabled by the client, write next to the source (kind `source.export`):
`notes.crv` becomes `notes.md`,
`notes.html`, or `notes.pdf`. The text exports expand includes on the same terms as
the preview. A missing target is created, an existing one is replaced as a
whole. If the target is open in the editor, a text export also replaces its
unsaved text. The text actions are offered only to clients that support creating files
in a workspace edit. All three can be turned off with the `exportActions`
setting. Most editors apply text edits to a buffer and leave saving to the user.

The PDF command id `carve.exportPdf` may also be registered by an editor
extension. To avoid registering it twice, the server does not advertise the
command or offer its PDF action by default. A client that can safely route the
server command can set `initializationOptions.carve.pdfExportCommand` to `true`.
This option is read at initialization, not from `.carverc.json` or a later
configuration change.

*Export as PDF* runs `crv2pdf` from `PATH` first, using the current document
buffer, or the executable set in the `carve.pdf.crv2pdfPath` initialization
option. If it is unavailable, the server renders HTML and prints it with an
installed Chrome, Chromium, or Edge browser in headless mode. Set
`carve.pdf.browserPath` to use a specific browser. These two options are nested
under `carve` in LSP initialization options, for example:

```json
{ "carve": { "pdfExportCommand": true, "pdf": { "crv2pdfPath": "/path/to/crv2pdf", "browserPath": "/path/to/chromium" } } }
```

The PDF action runs as a server command, so it works even when the client does
not support text workspace edits. A failure is shown in the client with the
tool's stderr. Neither tool is bundled with carve-lsp.

Completion inside a directive offers contained `.crv` paths, the target's
heading ids, the option names, and their value shapes. After `@region:` it
lists the regions the target declares: a Carve include reads only `%% #region`
markers, while a directive that also carries `@code` reads the source-comment
forms (`// #region`, `/* #region */`, `<!-- #region -->` and the rest). After
`@code:` it offers the same languages as a fence opener. Options that would
conflict with a selection already in the directive are left out. Every suggestion is
inserted in the spelling the directive grammar accepts: a fragment typed
without its separating space is repaired to carry one, since `{{ ch1.crv#id }}`
is not a directive at all and would silently degrade to prose.

## Editor setup

### VS Code

Install the
[vscode-carve](https://marketplace.visualstudio.com/items?itemName=markup-carve.vscode-carve)
extension, which bundles and auto-starts this server.

For a generic LSP client (e.g.
[vscode-languageclient](https://marketplace.visualstudio.com/items?itemName=adamvoss.vscode-languageclient)),
add to `.vscode/settings.json`:

```json
{
  "languageServerExample.serverCommand": "carve-lsp",
  "languageServerExample.serverArgs": ["--stdio"]
}
```

Or wire it up in a custom extension:

```ts
const serverOptions: ServerOptions = {
  command: 'carve-lsp',
  args: ['--stdio'],
};
const clientOptions: LanguageClientOptions = {
  documentSelector: [{ scheme: 'file', language: 'carve' }],
};
new LanguageClient('carve-lsp', 'Carve Language Server', serverOptions, clientOptions).start();
```

### Neovim (nvim-lspconfig)

```lua
local lspconfig = require('lspconfig')
local configs = require('lspconfig.configs')

if not configs.carve_lsp then
  configs.carve_lsp = {
    default_config = {
      cmd = { 'carve-lsp', '--stdio' },
      filetypes = { 'carve', 'crv' },
      root_dir = lspconfig.util.root_pattern('.git', '.'),
      single_file_support = true,
    },
  }
end

lspconfig.carve_lsp.setup({})
```

Add a filetype detection entry if your Neovim does not already recognize `.crv`:

```lua
vim.filetype.add({
  extension = {
    crv = 'carve',
  },
})
```

### Other editors

Any editor with LSP support can start the server as an external process:

- **Command:** `carve-lsp --stdio`
- **File extension:** `.crv` (language ID: `carve`)
- **Root pattern:** `.git` or the project root

## Browser use

`@markup-carve/carve-lsp/browser` exports the analysis functions without the
language-server transport or any Node.js built-in, for an editor that runs
them in the page (a CodeMirror or Monaco playground):

```js
import { analyzeCarve, completionAt, hoverAt, listContinuationEdits } from '@markup-carve/carve-lsp/browser'

const { diagnostics, symbols } = analyzeCarve(source)
const items = completionAt(source, { line: 3, character: 4 })
```

Positions are LSP positions (0-based line, UTF-16 character). File inclusion
stays off unless you pass `includes` with a `resolver` of your own; give it a
`paths` implementation too if your children are not plain file paths. The
exported set covers diagnostics, outline symbols, completion, hover, folding,
selection ranges, links, highlights, references, definitions, rename, inlay
hints, on-type continuation (`listContinuationEdits`, `continuationPrefix`,
`BARE_CONTINUATION_MARKER`) and list indent, quick fixes, table checks and
code lenses.

## Development

Contributor setup, testing, and maintenance notes are in the [development guide](development.md).

### Renaming files and folders

When an editor sends `workspace/willRenameFiles`, the server returns edits for relative links, image paths, and `{{ path }}` includes in indexed Carve documents. Folder moves are included. Editors that send only `workspace/didRenameFiles` receive a follow-up workspace edit. The server indexes `.crv` files in the workspace at startup, subject to its workspace index limits; open documents use their current buffer contents.
