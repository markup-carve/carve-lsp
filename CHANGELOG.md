# Changelog

All notable changes to carve-lsp are documented in this file.

The format follows [Keep a Changelog](https://keepachangelog.com/en/1.1.0/).

## [Unreleased]

## [0.2.5] - 2026-12-31

### Breaking

- Node.js 20.19 or later is required, as in carve-js 0.2.4 (#804).
- At most 1,000 includes expand in one document. A higher `carve.includes.maxResolverCalls` counts as 1000, and the log names the setting (#817).

### Fixed

- Cross-references follow carve-js 0.2.4. A shared id reaches the first heading or numbered block that carries it, also in a footnote, and a snippet used only in captions is expanded. Hover, completion, go to definition, references and rename agree with the render (#817).
- Renaming or moving a file changes only paths: snippets, link titles and query-only links stay as written, and a trailing slash is kept (#801).
- A file rename no longer sends its edits twice in JetBrains IDEs, where the second edit created the old file again. Links inside a moved folder are updated, and documents below a renamed folder are found under their new name (#802).
- Rename edits land in the right place in files with a byte order mark, and include paths that start with `#`, contain escapes or are named like a snippet are handled (#803).
- Find References, rename and highlights follow includes as each including file renders them, also with line selections, symlinked files and repeated includes (#765, #766, #771, #775, #805).
- Cross-references resolve by the id the engine links, including ids that differ only in Unicode normalization, and reach only numbered blocks and headings the render links to (#768, #781, #783).
- Rename declines an edit it cannot map safely, and it no longer writes into attribute values (#780, #781).
- Rename declines a new name that is already taken or that would capture another reference. Before, it silently redirected references (#808).
- Positions on the first line of a saved file with a byte order mark no longer count the mark, in rename and in Find References (#808).
- Reference labels fold whitespace as the engine does, and `[text][Heading]` without a definition reaches the heading (#762, #764).
- The id of an `=html` raw block is a fragment target (#763).
- Find References gives the same answer anywhere inside a usage or citation, skips cross-references that no render shows, and stays fast on long unclosed citations (#782, #784, #795).
- Workspace diagnostics no longer report a link to a heading that an include provides (#806).
- The workspace graph, backlinks and rebuild impact follow percent-encoded links, links with a query, reference-style links and images. A file rename also updates links that spell the name with escaped parentheses (#807).
- A relative `carve.includes.includeRoot` is used, resolved against the workspace folder. It was ignored, and the whole folder was the include root. Includes outside the named directory are now refused, and the preview and the exports expand includes. A path that leaves the workspace folder or names no directory is still ignored (#812).
- Converting a table is not offered when it would drop a comment, and nesting a list item keeps an attached block with its item. Formatting a range in a file with bare carriage returns keeps the selected text (#809).
- Enter on an ordered task starts the next item with an empty box. Un-nest makes the items below the moved one its children, also when they are indented with tabs (#811, #815).
- Aligning a table keeps attribute values and comments, and a pipe in a quoted attribute no longer counts as a column (#811, #815).
- The quick fix for a missing definition uses the label of its finding. Completion offers only headings and link definitions that a reference reaches, and no code languages after tildes. It also offers `body-rows`, `body-header-rows` and `body-header-cols` for tables (#810, #818).
- Code lenses above headings and captioned blocks count every reference in the same document, including `[Title][]` and `[x][Title]` (#815).
- A second Markdown or HTML export into an open, unsaved file replaces its text instead of adding to it (#815).
- Hover explains alignment marks, span marks and attribute keys in a table, and citations. Hover help names the 0.2 forms of headings, underline, strikethrough and highlight (#810, #818).
- Enter after a lowercase list marker such as `a. item` writes one space, not two (#818).
- An include limit out of range no longer stops all diagnostics. `carve.includes.maxBytes` above 8 MiB counts as 8 MiB, a limit that is negative or not a whole number is ignored, and the log names the setting (#820).
- Semantic tokens mark an include only where the engine reads one, not in a sentence, a heading, a table cell or a paragraph line (#819).
- Semantic tokens for snippets land in the right place in files with CRLF line endings. They were shifted, and some started before the line (#821).
- Semantic tokens cover parts of constructs that had none: extension names, raw formats, reference labels, citation keys, titles of definitions, divs and code fences, and smart typography. The quotes around a link title have the type of the link again (#816).

### Improvements

- Pins carve-js 0.2.4, the 0.2.4 spec and the carve-grammars v0.2.10 grammar. The separator row of a pasted Markdown table is reported as `markdown-table-separator-row` (#804).
- Code actions answer faster in documents with many tables or findings (#809, #811).
- `carve.workspaceGraph` edges and `carve.backlinks` results carry the source `range` of the first use, so a client can open the exact position (#797, #799).

## [0.2.4] - 2026-12-20

### Fixed

- Cross-reference completion after `</#` no longer offers ids of uncaptioned code blocks, which 0.2.3 offered and which give a broken link (#758).
- Table row and column actions keep a trailing `%%` comment on its row and stay available afterwards (#758).
- Find References on a heading in an included document again finds direct links to it in the including file (#758).

## [0.2.3] - 2026-12-19

### Fixed

- References and rename follow the parser in three more shapes: a quote whose first child is a nested quote with its own attribute line, an id on a numbered listing used in the same document, and a fence-like run inside a quoted title (#718, #720, #721).
- Cross-references follow the engine's targets: a captioned panel of any block type in a numbered group is a target for completion, hover and go to definition, and ids resolve in the main body before footnotes (#723, #725).
- Cross-references through includes and snippets follow the rendered output: find references, footnote numbers reached only through a snippet, and footnote lookup along an include chain (#726, #729).
- With includes merged, definition, references, hover and collapsed references all resolve through the merged document, as the render does, instead of jumping to a standalone heading the render never produces (#731, #733).
- The server's own `table-column-arity` check (a positional `aligns`, `valigns` or `widths` list with more entries than the table has columns) no longer raises an Error on every document. With carve-js 0.2.3 the eight style rules are opt-in, and this check now runs only when `severities` turns `table-column-arity` on. It also follows lint control comments (#717).
- Fix All passes the lint settings to the engine, so it rewrites a style rule such as `plus-attach` only when the settings turn that rule on, and it respects enabled extensions (#717).
- Fragment links `[text](#id)` go to the first element the render gives that id and skip ids the render drops (#744, #748). Raw blocks are not targets yet.
- Hover and crossref completion show the caption label the render links with, including snippets the render leaves unexpanded in captions and captions numbered through includes (#743, #751).

### Improvements

- Table code actions: insert, delete and move rows and columns, set a column's alignment and sort rows by a column. Each edit leaves the table aligned as `carve fmt --align-tables` does (#713, #722).
- Reads the attribute blocks that 0.2.3 fence and div openers carry: an id on an opener is a declaration for navigation and rename, a CSV fence opener's `aligns`, `valigns` and `widths` count for the arity check, and the near-miss key quick fix finds the key there. A code block's id is a fragment target, and listing captions are indexed (#717).
- Pins carve-js 0.2.3 and the 0.2.3 spec, and token scopes follow the carve-grammars v0.2.8 TextMate grammar (#717).
- The guide lists the opt-in style rules and shows how to turn them on (#717).

## [0.2.2] - 2026-12-15

### Improvements

- Renaming or moving a file or folder updates relative link and image destinations and Carve include paths in indexed documents. Clients that support `workspace/willRenameFiles` receive the edits before the rename; `workspace/didRenameFiles` provides a fallback (#714).

### Fixed

- With carve-js 0.2.2, Markdown export keeps a literal exclamation mark before a link, and the 0.1 upgrade action preserves the original meaning of arrow and comparison sequences such as `>>=` (#716).

## [0.2.1] - 2026-12-12

### Fixed

- Synchronize token scopes with the final Carve 0.2.1 arrow and comparison grammar and pin the matching 0.2.1 parser (#707, #708).
- Citation links navigate to their source again (#699, #708).

### Added

- **Nest list item** and **Un-nest list item** refactor code actions on a list item line. They apply the same parser-checked edit as `carve.listIndent` and are offered only when that edit exists, so clients that cannot bind the command to Tab (Kate, Helix, Neovim, Emacs) reach it through their code action menu (#695).

### Improvements

- Diagnostics reuse one parse per change and lint incrementally, so large documents report faster (#697, #698, #702, #703, #704).
- Include expansion uses the carve-js 0.2.1 tree result API (#700).
- The test client rejects pending requests when the server exits instead of hanging (#709).

## [0.2.0] - 2026-12-04

The server reads Carve 0.2 documents, offers a 0.1 to 0.2 upgrade action, and stays responsive on large files.

### Breaking

- The server runs on the Carve 0.2 engine (`@markup-carve/carve` 0.2): diagnostics use the 0.2 lint ids, positions and node shapes, and documents are read as 0.2 reads them. The "Escape the `+`" quick fix is gone with the 0.2 removal of the continuation marker (#650, #653).

### Fixed

- Analysis runs in a worker thread, so hover, completion and semantic tokens keep answering while a large document is linted. During a burst of 20 keystrokes, the longest event-loop block drops from 387 ms to 2 ms on a 270 KB document and from 1.3 s to 7 ms on 1 MB. A queued analysis is dropped when a newer version of the same document arrives. Without the worker script, analysis runs on the main thread as before (#670, #679).
- Hover no longer resolves every crossref in the document to answer for the one under the cursor, and caption targets are indexed once per parsed tree instead of walked per lookup. On a 270 KB document with 238 crossrefs, a hover takes 76 ms instead of 2.2 s; on 1 MB, 310 ms instead of 28 s (#670, #674).
- A diagnostic pull waits for the debounced analysis instead of analyzing at once. vscode-languageclient pulls on every change, so typing ran one full analysis per keystroke and the debounce never applied. A pull the client cancels is answered as cancelled without analysis. Over 20 keystrokes on a 270 KB document, the last report now arrives 0.8 s after the last keystroke instead of 5.2 s (#670, #673).
- Pointing a duplicate id or footnote back to its first declaration no longer rescans the document once per duplicate. A 1 MB document full of duplicates analyzes in 1.4 s instead of 3.3 s, the same as one without (#670, #672).
- A client that pulls diagnostics no longer also receives them pushed. VS Code keeps pulled and pushed reports in separate collections, so every finding showed twice. A change in an included file or a setting now sends `workspace/diagnostic/refresh` instead. Clients that cannot pull, or cannot take a refresh, still get pushed diagnostics (#671).
- A document pull carries a result id, and a pull whose report has not changed is answered `unchanged` instead of resending every diagnostic (#671).
- One parse per document version is shared by the analysis passes and the requests: the colon fence and table checks, hover, completion, list, table and include-selection handlers no longer parse the document again each. An analysis of a 270 KB document takes about 225 ms instead of 272 ms, and a repeated hover on the same version 15 ms instead of 61 ms (#670, #680).
- A keystroke no longer reparses the whole document to update the workspace index; the index scans a document the first time a query needs it (#678).
- The server advertises the shared PDF export command only when the client opts in (#649).

### Changed

- A `severities` entry also turns an opt-in 0.2 lint rule on, or off with `"off"` (#650).
- Include diagnostics come from the 0.2 engine's include pass and carry its rule ids: a missing target is `include-not-found`, a target outside the root `include-outside-root`, a resolver that throws `include-unreadable`, and an invalid option `include-option-invalid`. Ids and footnote labels are no longer renamed across includes, and a directive inside a sentence is text.
- Migration quick fixes and *Fix all Carve migration collisions* apply the rewrites of `carve lint --fix`, so a bare strike becomes `{~x~}`. The `carve-legacy` 0.1.17 alias is gone (markup-carve/carve-js#5086).
- *Export as Markdown* writes through the engine's `markdown` export writer again (markup-carve/carve-js#5057).
- The `semantic-span` lint extension reaches the lint rules again through the engine's `semanticSpan` extension (markup-carve/carve-js#5060).
- *Upgrade to Carve 0.2* (`source.upgrade`) and the `carve.upgrade` command rewrite a 0.1 document with the engine's upgrade and list what needs a person; a document the upgrade would render differently is left alone (#662).
- `lint.upgrade` (default off) runs the 0.1 migration rules and their quick fixes (#666).
- `render.headingShift` (0 to 5) shifts heading levels in the HTML preview and the HTML and Markdown exports (#685).
- Named snippets: go to definition, references, rename and expansion diagnostics, completion after `{{ $`, hover with the snippet value, outline symbols and semantic tokens (#683, #684).
- Semantic tokens come from the compact carve-grammars 0.2 TextMate grammar, including leaf extension lines and glued div names. Grammar compilation is spread across short tasks so the first diagnostics pull stays responsive (#663, #692).

**Full Changelog**: https://github.com/markup-carve/carve-lsp/compare/v0.1.17...v0.2.0


## [0.1.17] - 2026-11-26

A patch release that stops the server from keeping a CPU core busy while a large workspace is open.

### Fixed

- Parser offsets convert to string indices through a per-document table instead of a scan from the start, so indexing and position lookups no longer grow quadratically with file size. Indexing a 2,800-file workspace drops from about 27 s to 3 s (#668).
- `workspace/diagnostic` answers with result ids, reports unchanged documents as `unchanged`, and holds the request open until the workspace changes. Before, every pull returned a full report for every indexed file, and clients that re-pull right away kept the server busy indefinitely (#668).

## [0.1.16] - 2026-11-12

The server follows the carve-js 0.1.16 readings: braced table alignment, the renamed lint rules and the new lint severities.

### Breaking

- The `table-alignment-run-padding` quick fix answers `table-marker-run-padding`, its replacement, and the `raw-block-syntax` quick fix is gone with the retired rule (#639).

### Added

- *Export as PDF* source action through `crv2pdf` or Chromium; `carve.pdf.crv2pdfPath` picks the executable (#642).
- A quick fix rewrites a deprecated 0.1.13 alignment prefix in the braced spelling (`|=>` as `|={>}`), and semantic tokens mark braced alignment as keywords (#639).
- Engine hint findings, such as `thematic-break-spelling` and `markdown-italic-underline`, are published with LSP severity Hint (#639).
- The "Escape the `+`" quick fix also answers `refused-continuation-marker` (#643).

### Fixed

- Frontmatter opened with a format token (`--- toml`, `---yaml`) gets its semantic tokens (#638).
- *Align table* keeps an authored GFM separator row instead of refusing the table (#639).
- Enter after a letter or roman `.` item writes two spaces after the next marker, and Shift+Tab refuses an outdent that leaves a marker between two columns (#639).
- An escaped pipe does not open braced alignment tokens, and an unclosed `%%%` fence hides the rest of the document (#639).

### Changed

- Requires `@markup-carve/carve` 0.1.16 (#639, #643, #647).

## [0.1.15] - 2026-10-25

### Added

- Formatting and semantic tokens recognize progress `[/]` and blocked `[!]` task markers (#620).

## [0.1.14] - 2026-10-23

### Fixed

- `.carverc.json` applies key by key when the client sends a `carve` section: a key the client sends wins, a key it leaves out comes from `.carverc.json` (#585).
- A `workspace/didChangeConfiguration` with `settings: null` no longer resets `format.alignTables`, `formatter`, `includeRoot` and the other client settings to their defaults (#585).
- Go to definition on a region include lands on the first line of the region instead of the top of the file (#586). It now uses the engine's `selectIncludeRegion`, so a Carve include matches only `%% #region` and a `code` include also matches source-comment markers such as `/* #region */` (#598, #588).
- Semantic tokens leave the body of a `csv` or `tsv` table fence to the editor grammar instead of painting operators and strings over its fields (#594).

### Added

- Semantic tokens mark attribute words that change the element as `keyword`: `table`, `loose`, the pipe-table layout keys, and `kbd`, `abbr` and `time` on a span; with the `semantic-span` extension also `samp`, `var`, `cite` and `dfn` (#580).
- Include completion offers the region option and both code option spellings, lists the regions a target declares, and offers languages after `code:` (#592).
- *Convert to pipe table* and *Convert to CSV table* code actions, offered only when the converted document renders to identical HTML (#595).
- Lint findings from included files are published at their include directive (#598, #590).
- Quick fixes for the new lint findings: escape a refused `+` as text, move a list marker or description separator to the column the finding names, and replace a near-miss consumed key with the suggested one (#612).

### Changed

- Tab and Shift+Tab keep a continuation marker `+` on the moved item's marker column, and refuse a move past a `+` that belongs to an ancestor (#598).
- Requires `@markup-carve/carve` 0.1.13 or later (#598).

## [0.1.13] - 2026-10-18

### Added

- Optional table alignment is available through `format.alignTables` and the **Align table** action (#565; markup-carve/carve#3184).
- Completions and semantic tokens recognize bare empty link definitions while excluding footnote and abbreviation labels (#566; markup-carve/carve#2878).
- Includes use an open editor buffer in previews and diagnostics, and including documents refresh when that buffer opens, changes or closes (#570).

### Changed

- Requires `@markup-carve/carve` 0.1.12 or later for empty-reference parsing (#569).

## [0.1.12] - 2026-10-15

### Fixes

- Enter after a `:::` or code fence opener keeps the cursor on the new body
  line. The closer is sent as a separate edit at the start of the next line
  instead of at the cursor, where VS Code and LSP4IJ moved the cursor past it;
  a container lead such as `> ` is still inserted at the cursor. On the last
  line of a document there is no next line, so the answer stays one insert at
  the cursor and the client decides where the cursor goes (#555).
- The server no longer exits when a client refuses a capability registration
  (`client/registerCapability`). It logs a warning and keeps serving without
  the configuration notifications or file watchers it asked for (#556).
- In a document with CRLF line endings, the closer that Enter writes after a
  `:::` or code fence opener ends in CRLF too, instead of a bare LF (#559).

## [0.1.11] - 2026-10-14

### Fixes

- Footnote navigation, rename, code lenses and highlights work against carve
  0.1.11, which names a reference's label `label` instead of `id`. Requires
  `@markup-carve/carve` 0.1.11 or later (#552).
- `broken-crossref` and other lint diagnostics keep their range after an emoji
  or other astral character on the line (#549).
- Headings, folds, inlay hints and semantic tokens now reach blocks inside list
  items, definitions and footnote bodies; footnote bodies fold (#547, #549).
- A heading's section fold and outline range end with the container the
  heading sits in, and before the next heading's attribute line (#549).
- Outline symbols span their whole section, so a subheading sits inside its
  parent's range; the selection range is the heading line at its real length (#549).
- Semantic tokens color list and quote markers on every line, the bare `.`
  marker, and the opener and closer of `::: >` and other `:::` containers (#549).
- A `:::` container whose title is unquoted pairs with its closer, since the
  engine keeps the container and drops only the invalid metadata (#548, #552).
- Enter inside a code, raw or comment block no longer inserts a `> `, `| ` or
  description prefix copied from the block's text (#548).
- Enter after a colon fence opened on a list item, footnote label or quote line
  now inserts the closer at the container column instead of continuing the
  list or quote; `continuationPrefix` returns the cursor-line lead before the
  first newline (`> \n> :::`) (#548).
- A colon fence opened on a footnote label pairs with its closer at the body
  indent, and fence columns after an astral character are UTF-16 (#548).
- Tab and Shift+Tab work on items whose marker carries attributes (`-{.c} b`) (#548).
- The alignment-run padding quick fix edits the reported cell, and the run is
  reported once; table diagnostics read tables from the AST, so fenced, quoted
  and code-span pipes no longer miscount (#548).
- The missing footnote and link definition quick fixes add a blank line so the
  definition does not join a trailing paragraph (#548).
- Formatting no longer adds a final newline that would change the render, such
  as at the end of an unclosed code block (#548).
- Enter on a `:::` opener that already has its closer no longer inserts a
  second one; an unclosed opener nested in a closed container still gets its
  own (#538).
- Typing `{{ ` no longer offers attribute completions inside the include
  directive (#538).
- A `:::` container inside a block quote (`> ::: note` ... `> :::`) now pairs
  with its closer, so highlight, closer hover, the closing inlay hint and
  linked fence editing work there. A container its quote ended no longer
  claims a later closer (#546).
- Workspace navigation reads the parsed document: references, definitions,
  rename, code lens counts and highlights ignore code, raw blocks, comments and
  code spans, and find headings and captioned figures inside list items,
  definitions and footnotes (#550).
- Footnote and link-reference labels are scoped to their own document, so
  renaming one no longer edits other files and another file's definition no
  longer resolves it. Generated heading ids in two files are no longer reported
  as duplicates (#550).
- Renaming a generated heading id inside a block quote, list item or footnote
  writes the `{#id}` line inside that container (#550).
- Rename refuses an id that `{#id}` cannot hold (#550).
- Cross-references with non-ASCII ids (`</#Über-uns>`) navigate and complete (#550).
- Go-to-definition on a collapsed `[Heading][]` jumps to the heading (#550).
- Hover no longer guesses emphasis from slashes or asterisks the parser reads as
  text, and describes references in footnote bodies and line blocks (#550).
- Document links come from the parsed links: parentheses in a destination,
  `ftp:` autolinks and reference definitions in a block quote work, and links
  inside code are no longer linked (#550).
- Semantic span completion offers the `[Tab]{kbd}` form inside a span's
  attribute block instead of `:kbd[x]` after any colon (#550).
- Include go-to-definition and path completion skip directives in code,
  comments and code inside block quotes (#550).
- The bare-marker check no longer treats a tab separator or a mixed-case roman
  numeral as a list marker, so Enter leaves that paragraph text alone (#462).
- An ordered list whose delimiter the engine omits reads as the default `.`, so
  Enter after `1. a` continues it and outdenting keeps the parent's numbering (#512).

### Improvements

- Enter continues a list: bullets repeat, ordered markers advance in their
  list's style, a task box restarts unchecked, and Enter on a bare marker ends
  the list. This works inside quotes, footnote bodies, descriptions and divs (#459, #465).
- Tab and Shift+Tab indent and outdent list items to the column where Carve
  nests them (#466).
- An inlay hint marks a bare list marker on the line being edited (#461).
- A browser entry exposes the analysis functions without Node imports, for
  editors that run in the page (#523).
- Enter after an ordinary line no longer parses the whole document to decide
  that nothing continues (#553).
- Semantic tokens stay linear on very long lines, and inlay hints no longer
  re-split the document per heading. Folding, inlay hints, semantic tokens and
  diagnostics share one parse of an unchanged document (#549).
- On-type continuation: Enter after a code fence opener inserts the matching
  closer; an attributed list item (`-{.c} a`) continues with a plain marker;
  `:: term` and `: def` continue with `: `; and Enter on a content-less `: ` or
  `> ` line removes it, ending the list or one quote level. The new
  `BARE_CONTINUATION_MARKER` export lets a browser host recognize the bare
  `: ` marker (#538).
- Completion offers the placement markers, the extension containers and the
  `>`, `|`, `\` forms after `::: `, code languages and raw formats after a
  fence opener, and matching heading titles as `[Heading][]` after `[` and a
  character (#538).

## [0.1.10] - 2026-10-08

### Fixes

- A heading title keeps the highlighting of the inline markup inside it, and a
  trailing comment on the heading line is colored as a comment rather than as
  part of the title. Code spans in a title are recognized by their backtick-run
  width, and an escape before an opening backtick no longer opens a span
  (#408, markup-carve/carve#2682).
- Go to definition, find references, document highlights and code lenses
  compare every name exactly, matching what the engines resolve. `</#id>` and
  `[text](#id)` find a heading or captioned host only by its exact id, inside
  an include seam too; a collapsed `[Heading][]` counts as a usage only when
  its label equals the heading's text; `[[Page]]` compares the page name
  exactly. Ids stay case-preserving, and workspace symbol search keeps its
  case-insensitive substring match (#420, markup-carve/carve#2732).

## [0.1.9] - 2026-09-30

### Fixes

- An include warning raised inside a child anchors at the directive that pulled
  that child in, which the engine now reports on the warning itself. An
  occurrence that degrades on its own no longer anchors at a sibling occurrence
  of the same target, and a child reached under two top-level directives no
  longer anchors both at the later one (#224, #268,
  markup-carve/carve-js#1956).
- A child pulled in by a line-range selection reports its positions in its own
  file rather than in the slice, for include warnings and for go to definition
  alike. The engine rebases them from 0.1.8 on, so this server's compensation
  for slice coordinates is gone and a target written once sliced and once whole
  reports its file line for both (#233, #239, markup-carve/carve-js#1862).

### Improvements

- The engine dependency is a caret range again, `^0.1.9` on the published carve
  package, so an engine fix reaches editors without a release of this server.
  It was exact for 0.1.7 only because position units moved inside the `0.1.x`
  line (#237, #390).
- Installing this release resolves the engine onto carve-js 0.1.9, which stops
  `unattached-block-attribute` firing on the canonical `{empty}` sentinel this
  server's own formatter emits (markup-carve/carve-js#2409).


## [0.1.8] - 2026-09-30

### Fixes

- A fenced code or raw block no longer carries a whole-block `string` semantic
  token, so the editor's own grammar colors the body and only the fence lines
  are tokenized (#263, #264).
- Hover and semantic tokens tolerate a table cell that carries no inline
  children, a shape the engine's schema now admits for a cell imported from
  another format (#287).

### Improvements

- Source actions *Export as Markdown* and *Export as HTML* write the rendered
  document beside the source, and the new `exportActions` setting turns them off
  for an editor that ships its own export command (#261, #262).

## [0.1.7] - 2026-09-21

### Added

- **Include selections.** A `@lines` range or a section named on an include
  directive is diagnosed, navigable and completable: an unknown section, a range
  past the child's end and a directive naming both are reported, go to
  definition lands on the selected part rather than the top of the file, and
  completion offers the sections a target declares (#186).
- A crossref whose target an included file supplies now resolves, for headings
  and for captioned hosts, because it is answered from the merged document
  rather than from each child's source (#226).
- An include warning raised inside a child is located there: the diagnostic
  keeps a range in the open document and carries `relatedInformation` pointing
  at the position in the file the problem is actually in (#204, #228).
- §19 resolver bounds: `carve.includes.maxResolverCalls` caps the resolver calls
  one walk may make, a refusal is terminal instead of retried, and a target that
  is not a regular file is rejected and reported as `include-non-text` (#191).
- `carve.previewHtml` expands includes when `carve.includes.includeRoot` is
  configured, through the same resolver and limits as diagnostics. Without a
  root the preview renders the source as before (#235).

### Changed

- The include walk is the engine's. `resolveIncludes` is an adapter over
  `expandIncludes` and `findDirectiveSites` instead of a second copy of the
  walk, so §19's merge rules have one spelling again (#225).
- The engine dependency is pinned exactly to `@markup-carve/carve` `0.1.7`
  instead of a caret range. This release corrects for 0.1.7 reporting a
  line-range child's positions in slice coordinates, and carve-js `main` already
  reports them in file coordinates, so a caret would let a later engine shift
  them twice (#233).

### Fixed

- A refused include reads as a refusal rather than a missing file. A denial
  publishes `include-denied` and names the policy that refused it, instead of
  sending the author after a typo that is not there (#193).
- A blank or relative `carve.includes.includeRoot` is treated as absent rather
  than as the server's working directory (#195).
- A quoted include option value is read as one value, so a path or section name
  containing a space survives (#212).
- An include diagnostic no longer drifts when an astral character precedes the
  directive. An AST offset counts codepoints and was being used to index a
  UTF-16 string (#230).
- A named pipe inside the include root no longer hangs diagnostics or the
  preview. The resolver refuses anything that is not a regular file before
  opening it (#236).

## [0.1.6] - 2026-09-09

### Changed

- The engine dependency `@markup-carve/carve` is a caret range (`^0.1.5`) instead
  of an exact pin, so an engine fix reaches editors without a release of this
  server. This release resolves carve 0.1.6 (#163).

### Fixed

- Tracking carve 0.1.6 picks up the engine's table-continuation lint fix: `carve
  lint` no longer reports `djot-plus-bullet` on a continuation row of a core,
  documented table construct (markup-carve/carve-js#1571,
  markup-carve/carve-js#1572).

## [0.1.4] - 2026-08-27

### Added

- Workspace intelligence: a versioned index of headings, captions, footnotes,
  citations and link-reference definitions across `.crv` files, behind workspace
  symbols and cross-file definition, references, completion and rename.
  Renaming a generated heading ID inserts an explicit `{#new-id}` declaration
  before rewriting its references. The initial census is bounded to 10,000 files
  and 64 MiB and skips `.git` and `node_modules` (#103).
- Document links, document highlights, selection ranges, generated-heading-ID
  inlay hints, contained include-path and included-section completion, and the
  `carve.previewHtml` and `carve.showAst` commands (#103).
- LSP 3.17 pull diagnostics alongside the existing push path, plus semantic-token
  full, delta and range support with table-specific tokens (#103).
- Safe fixes for malformed raw blocks, blockquote spacing, table alignment
  padding and missing footnote or link definitions, and table diagnostics for
  alignment-run padding, column metadata arity, marker/attribute overlap and
  width totals (#103, markup-carve/carve#1344).
- `.carverc.json` and client configuration for lint platforms, extensions, inlay
  hints, formatter mode and per-rule severity overrides (#103).
- Conservative range formatting and on-type continuation for quotes, tables and
  definitions; canonical migration formatting stays explicit opt-in (#103).
- **Colon-fence editor tooling** (#150, markup-carve/carve#1727). Matching
  opener/closer highlighting, linked editing that resizes both fences at once, a
  closer hover, nesting inlay hints, a `colon-fence-length-mismatch` diagnostic
  and its two fixes, and a same-width closer inserted after Enter on a typed
  opener.
- **The workspace document graph is exposed** (#141): backlinks, unresolved
  references, generated navigation and rebuild impact as workspace commands,
  plus workspace diagnostics for dead references and duplicate ids.

### Fixed

- **A colon fence is recognized by its shape, not by a list of node types**
  (#161, #157, markup-carve/carve#1718). The fenced block quote is a `block_quote`
  carrying `fenced: true` rather than a type of its own, and `figure_group` was
  never named either, so both fell through the hand-written chain: no
  opener/closer pair, no highlight, no linked editing, and no
  `colon-fence-length-mismatch` inside one. Openers are now read off the
  schema-described shape - a block container whose start lands on a `:::` run -
  and pairing walks the source, because some kinds span their closing fence and
  a `::: >` quote does not. A colon fence inside a footnote body is seen too.
- **A colon followed by only whitespace no longer continues a description**
  (#161, spec PART 2, markup-carve/carve#1830). On-type continuation treated `: ` as
  an open description body; the marker opens nothing, so there is nothing to
  indent into. A real marker now continues at the content column its separator
  run sets rather than always two.
- The formatter preserves blank-line runs, trailing blank lines and trailing
  whitespace, each of which can be structural Carve source. Adding a missing
  final line ending is the one normalization it keeps, and the formatter is now
  gated on rendered-HTML equivalence across every corpus document (#108, #105).
- **`package.json` is importable, so the installed version can be read back**
  (#118, #117). The subpath was not in `exports`, so reading it threw
  `ERR_PACKAGE_PATH_NOT_EXPORTED` - which reads as the package being absent
  rather than the subpath being closed. Only that one file is opened; every
  other path stays refused.
- The Carve engine resolves from the npm registry at exactly `0.1.5`, so
  installing the server needs no Git or GitHub reachability and npm verifies the
  tarball against an integrity hash. An unreleased `github:` commit pin that had
  removed that guarantee is reverted (#122, #120).

## [0.1.3] - 2026-08-18

### Added

- Advertise full-document semantic tokens and answer
  `textDocument/semanticTokens/full` requests. Unlike a line-local TextMate
  grammar, the parsed token stream can distinguish an unclosed top-level `%%%`
  comment fence (which degrades to a one-line comment) from a closed comment
  fence, so one stray opener no longer has to scope the rest of the document as
  a comment (markup-carve/carve-lsp#101).

- **Composite figures are a container the server knows** (spec PART 9 §4c,
  markup-carve/carve#1215). A bare `::: figure` fence parses to a `figure_group`
  node, which the server had no case for, so the container silently stopped
  folding, hovering and producing semantic tokens. It now folds like any other
  fenced container, hovers with its own description, and its opener carries the
  reserved kind word as a `type` token - including the `^ ` caption below the
  CLOSING fence, which belongs to the group rather than to anything inside it.
  `::: ` completion offers `figure` alongside the eight admonition kinds, listed
  separately because it is not a ninth one. An opener carrying a title or a
  `[label]` is unchanged and still an admonition.

- **A cross-reference reaches a captioned host, not only a heading** (spec PART
  9R R4, markup-carve/carve-lsp#79). `</#id>` naming a figure, a table, a
  composite figure or one of its panels now completes, jumps to its host, finds
  its usages, and hovers with the text it resolves to - "Figure 2" for a group,
  "Figure 2a" for its first panel. Every crossref feature walked headings only
  before this, so a reference to a plain captioned figure - a construct that
  predates composite figures entirely - offered no completion and jumped
  nowhere. Hovering one reported it as a heading, because no case existed for
  the reference and the lexical fallback matched the `#` inside it.

  The number is the engine's own resolved `caption_number`; only the panel
  letter (a..z, then aa) is derived here, and the tests pin it against the
  anchor text the engine renders for the same id. An unnumbered group's panels
  stay anchors without crossref text, which is what PART 9 §4c says they are,
  and completion leaves such an id out rather than offering a reference that
  renders as literal text. Find-references answers from the declaration too -
  the block-attribute line above a captioned host, which is where its id is
  actually written - and not only from a usage.

- **The outline carries a composite figure and nests its panels.** The group is
  named by its caption, says how many panels it holds, and hangs under the
  section it appears in - a group takes no heading level, so it never closes
  one. A panel is named by its own caption, falling back to the letter a
  crossref would use for it.

### Changed

- The `@markup-carve/carve` dependency moves from its development commit pin to
  the published `0.1.4` release. Besides the composite-figure support this
  server needs, 0.1.4 fixes URL sanitization for every candidate in list-valued
  attributes such as `srcset`; consumers no longer need Git to install the LSP.

- Diagnostics are coalesced per document instead of running on every keystroke
  (markup-carve/carve-lsp#68). Analysis is whole-document - a full parse and
  resolve plus the migration and lint passes - so one run per edit multiplies
  that cost by the typing rate on large files. Edits now settle for a short
  window (120 ms by default) and produce one run, and a queued run is REPLACED
  rather than queued behind, so diagnostics computed for a superseded version
  are never published. Opening a document still analyzes immediately, and
  closing one cancels any queued run.

### Added

- Track resolved and missing local include dependencies with dynamic file
  watchers. A child change invalidates bounded source and parsed-tree caches
  and revalidates every open including document.
- Go to definition on an include directive opens the contained child through
  the same guarded resolver used for diagnostics.
- Include headings in document-symbol results with locations attributed to
  their child files.

## [0.1.2] - 2026-08-10

### Added
- **File inclusion (`{{ path }}`) is resolved, and its failures are
  diagnostics.** Off by default: the server enables it only when the client
  asks, and under `"auto"` only for a workspace the client reports as trusted.
  Targets must canonicalize inside the containment root (the workspace root
  unless overridden), so a symlink or `..` path leaving the root, and an
  absolute path outside it, are refused. Remote URLs are never fetched.
  Recursion depth and total expanded bytes are both bounded. Settings live
  under `carve.includes`; see the README.

### Fixed
- **The engine is pinned exactly rather than by range.** `@markup-carve/carve`
  was depended on as `^0.1.2`, which is `>=0.1.2 <0.2.0` - precisely the range
  `docs/versioning.md` says may carry behavior changes before 1.0. Every
  sibling repo in the org pins an exact version or commit. A new test asserts
  the unit the pinned engine's AST columns count in, so a release that changes
  it fails here rather than shipping positions that are right on ASCII and
  wrong on any astral character.

- Both footnote forms keep their `variable` semantic token across the carve-js
  AST split. carve-js split `footnote` into `footnote_ref` and
  `inline_footnote` (markup-carve/carve#405); this package pins a published
  `^0.1.2` that still emits the old name, so all three are accepted and the two
  can be released in either order. Without it the split node falls through to
  the default and loses its token - a footnote marker silently stops being
  highlighted.

### Fixed

- Critic comments keep their `comment` semantic token across the carve-js AST
  rename. carve-js renamed the node type `critic-comment` to `critic_comment`
  (markup-carve/carve-js#454); this package pins a published `^0.1.2` that still
  emits the old spelling, so both are accepted and the two can be released in
  either order. Without this the node would have fallen through to the generic
  brace handling and highlighted as a `keyword` - a mis-colored comment rather
  than a visible failure.

- The plain-text walks behind outline symbols, cross-reference matching and
  go-to-definition no longer drop `smart_punctuation` nodes. Carve represents a
  typographic substitution as its own inline node rather than writing the glyph
  into the text buffer, and the if/else-if chains had no final branch, so every
  quote, apostrophe, dash and ellipsis silently vanished from the extracted
  text: `# Don't repeat yourself` became `Dont repeat yourself`. The shared
  fallback resolves the node's glyph, or its source run when the glyph is not
  set, and stays silent for anything else.

## [0.1.1] - 2026-07-27

### Changed

- Track carve-js `0.1.2`: follow the spec node-type vocabulary (the snake_case
  AST discriminant rename) and depend on the published `@markup-carve/carve`
  `^0.1.2` instead of a git-sha pin, so the package installs self-contained.

### Added

- Handle the inline literal `` !`…` `` construct.

## [0.1.0] - 2026-07-15

### Added

- Initial Carve language server: diagnostics, hover, and the `carve lint`
  integration.
