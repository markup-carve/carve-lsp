# Cloud report: carve-lsp list outdent, include root, include cache

Base: `origin/main` at `dcc26af`. Branch: `cloud/b14-lsp`. Spec checked at `1699cd0`.

## What changed

| Issue | Commit | Change |
| --- | --- | --- |
| 829 | Keep unselected items when a list item is outdented | The items of a further list below the outdented item, and lists that repeat a number other than one, become children instead of text. If no shift keeps an item an item, there is no edit (exception: tabs, see below). |
| 831 | Move lines of only spaces in a code block with their list item | The line moves with its fence when an item is nested, outdented or taken along. Blank lines outside code, raw and comment blocks stay as they were. |
| 831 | Answer carve.listIndent for a whole selection | `{ uri, lines: [..], direction }` returns one answer per line, each stopping at the next selected sibling that moves by its own answer. Siblings come from the parse tree, so a shifted quote marker no longer matters. `{ uri, line, direction }` works as before. |
| 828 | Turn includes off when a relative include root names no directory | Off for that workspace folder only, on again once the directory exists, without a settings payload. The log says that includes are off. |
| 830 | Read an include again after its folder is swapped | Device, inode and status change time count besides size and modification time, in the include cache, the parsed child cache and the workspace index. |

The `lines` argument has the form that the `prep025/intellij-carve` branch of intellij-carve already sends to its patched server.

Order: cases that change text first (829, 831), then 828 and 830.

## Changelog lines

- Fixed: outdenting a list item no longer turns an item that was not selected into text.
- Fixed: lines of only spaces in a code block move with their list item, so the code keeps its spaces.
- Added: `carve.listIndent` accepts `lines` for a whole selection and returns one answer per line, without repeating the siblings.
- Fixed: a relative `carve.includes.includeRoot` that names no directory, or leaves the workspace folder, turns includes off for that folder instead of using the whole folder.
- Fixed: an included file is read again after its folder is replaced by one with the same file sizes and times.

## Tests

- Whole suite before: 2062 tests, 2051 passed, 0 failed, 11 skipped. After: 2070 tests, 2059 passed, 0 failed, 11 skipped (the 11 were skipped before too).
- 8 new tests. All but one were run against the code before their fix and failed. The exception is the new test for a selection: it calls a function that did not exist, so it was not run on the old code. The base output for that case is in the repro below.
- CI steps run: `npm ci`, `npm run build`, `npm test` (after the changes split into 4 shards with the same files), `node tools/examples-through-server.mjs tests/spec/spec/0.2/conformance/examples.json` (615 documents, 0 threw). Also `npm run typecheck`. The repository has no lint script.
- Generated lists, old against new code: in 138,800 outdents and indents of space-indented lists, 2,881 cases that lost or gained an item are fixed, 142 return no edit now, and no result that kept every item changed. In 41,600 moves of items with fenced code no code changed (14,092 did before). In 32,400 selections with several items no item was lost or gained.

Expectations changed, all named by issue 828 ("a relative root that names no directory, or leaves the workspace folder, turns includes off"):

- `include-settings.test.ts`, "a relative includeRoot resolves against the workspace folder of the document": `..`, a link out of the folder, a missing name and a file now give no include options, and a directory created later gives its own root.
- `include-root-containment.test.ts`: the tests for a missing relative root and for `..` now expect no target.

## Comparison over the spec repository

All 1322 `.crv` and `.md` files: HTML, formatted source and reports before and after, plus 1030 list moves (the first 25 items of each file under 12,000 characters). No difference.

## Time (median of 7, old / new, two rounds)

| Case | Old | New |
| --- | --- | --- |
| Outdent in an ordinary 128 KB document | 266 / 248 ms | 255 / 244 ms |
| Indent in an ordinary 128 KB document | 87 / 82 ms | 83 / 86 ms |
| Outdent, input of 829 repeated to 128 KB | 1515 / 1483 ms | 1659 / 1625 ms |
| Outdent, fence input of 831 repeated to 128 KB | 301 / 309 ms | 343 / 326 ms |
| 1000 cached reads of a 128 KB include | 11.9 / 12.3 ms | 13.5 / 12.5 ms |

The input of 829 costs about 10 % more, because the result is checked with one more attempt. A selection of 180 items was answered in 0.5 to 0.8 s in the process, with 17,677 bytes instead of 1,638,343.

## Repro

Save as `repro.mjs`, then `node repro.mjs "$PWD/dist"` after `npm run build`:

```js
import {mkdirSync,mkdtempSync,renameSync,utimesSync,writeFileSync} from 'node:fs';import {pathToFileURL} from 'node:url';import {tmpdir} from 'node:os'
const dist=process.argv[2];const {LspStdioClient}=await import(dist+'/lsp-stdio-client.js');const apply=(s,edits)=>{const L=s.split('\n');for(const {range:{start:a,end:b},newText} of [...edits].sort((x,y)=>y.range.start.line-x.range.start.line))L[a.line]=L[a.line].slice(0,a.character)+newText+L[a.line].slice(b.character);return L.join('\n')}
const d=mkdtempSync(tmpdir()+'/w-');mkdirSync(d+'/book');const text='{{ out.crv }}\n';writeFileSync(d+'/main.crv',text);writeFileSync(d+'/out.crv','Out.\n');writeFileSync(d+'/book/in.crv','A.\n')
const href=p=>pathToFileURL(p).href;const start=async root=>{const c=LspStdioClient.spawnServer(dist+'/server.js');await c.request('initialize',{processId:null,capabilities:{},rootUri:href(d),initializationOptions:{carve:{includes:{enabled:'on',includeRoot:root}}}});c.notify('initialized',{});return c}
const open=(c,uri,t)=>c.notify('textDocument/didOpen',{textDocument:{uri,languageId:'carve',version:1,text:t}})
let c=await start('book');const uri=href(d+'/main.crv');open(c,uri,text);const def=async()=>{const u=(await c.request('textDocument/definition',{textDocument:{uri},position:{line:0,character:5}}))?.uri;return u?u.split('/').pop():'none'}
const o=[await def()];renameSync(d+'/book',d+'/gone');o.push(await def());c.notify('workspace/didChangeConfiguration',{settings:{carve:{includes:{enabled:'on',includeRoot:'book'}}}});o.push(await def());console.log('828 steps 1-3:',o.join(', '));await c.stop()
c=await start('book');open(c,uri,text);console.log('828 start without book:',await def(),'|',c.logMessages().join().replaceAll(d,'WS'));await c.stop()
c=await start('.');const t=new Date(1.7e12);for(const [f,x] of [['a','Old.\n'],['b','New.\n']]){mkdirSync(d+'/'+f);writeFileSync(d+'/'+f+'/c.crv',x);utimesSync(d+'/'+f+'/c.crv',t,t)}
const u2=href(d+'/m2.crv');open(c,u2,'{{ a/c.crv }}\n');const pre=()=>c.request('workspace/executeCommand',{command:'carve.previewHtml',arguments:[u2]});const p=[await pre()];renameSync(d+'/a',d+'/z');renameSync(d+'/b',d+'/a');p.push(await pre());console.log('830 before and after swap:',JSON.stringify(p))
let n=0;const li=async(s,extra)=>{const uri=`untitled:${n++}.crv`;open(c,uri,s);return c.request('workspace/executeCommand',{command:'carve.listIndent',arguments:[{uri,direction:'outdent',...extra}]})}
let s='1. a\n    - x\n   2. y';console.log('829:',JSON.stringify(apply(s,await li(s,{line:1}))))
s='- a\n  - b\n    ```\n    x\n      \n    y\n    ```';console.log('831 blank code line:',JSON.stringify(apply(s,await li(s,{line:1}))))
const many='- p\n'+Array.from({length:180},(_,i)=>`  ${i+1}. item\n`).join(''),lines=Array.from({length:180},(_,i)=>i+1);let t0=Date.now();let a=await li(many,{lines});if(!a)a=await Promise.all(lines.map(line=>li(many,{line})));console.log('831 selection of 180:',JSON.stringify(a).length,'bytes,',Date.now()-t0<2000?'under':'over','2 s')
await c.stop()
```

Output on the base:

```
828 steps 1-3: none, none, out.crv
828 start without book: out.crv | Carve: ignoring carve.includes.includeRoot because it is relative ("book") and names no directory in the workspace folder WS; falling back to the workspace root.
830 before and after swap: ["<p>Old.</p>","<p>Old.</p>"]
829: "1. a\n- x\n   2. y"
831 blank code line: "- a\n- b\n  ```\n  x\n      \n  y\n  ```"
831 selection of 180: 1638343 bytes, under 2 s
```

Output on this branch:

```
828 steps 1-3: none, none, none
828 start without book: none | Carve: includes are off for the workspace folder WS because of carve.includes.includeRoot: it is relative ("book") and names no directory in the workspace folder WS.
830 before and after swap: ["<p>Old.</p>","<p>New.</p>"]
829: "1. a\n- x\n  1. y"
831 blank code line: "- a\n- b\n  ```\n  x\n    \n  y\n  ```"
831 selection of 180: 17677 bytes, under 2 s
```

## Points that did not match

Issue 814: the three ticked points are fixed on the base already, nothing changed.

- Code lenses: a heading used through `[Heading][]`, `[it](#h)` and `</#h>` shows "3 references", Find References returns 3. A table with a numbered caption used through a fragment link and a cross-reference shows "2 references", Find References returns 2. `[Child][]` with an include that holds `= Child` gives no report, while `[Nope][]` gives `unresolved-reference-link`.
- Table alignment: `|a|{title="a|b"}` becomes `| a         |{title="a|b"}`, the quoted pipe is no column.
- Un-nest with tabs: `1. a`, tab `1. b`, tab `2. c`, two tabs `more`, tab `3. d` gives `2. b`, tab `1. c`, two tabs `more`, tab `2. d`.

Issue 831: the single-line request still returns all siblings, as before. Only a client that sends `lines` gets the short answers; vscode-carve sends one request per line today.

## Still open

- 829 with tabs: when lines below are indented with tabs and cannot move by the needed columns, they stay as written and a sibling can still become text (`9. a`, `   1. b`, `   2. c` with a tab in a fence). The existing test "siblings stay as written where a tab in code or behind the marker would not move along" fixes this result, so it was kept.
- A tab-indented text line of the outdented item can become an item: `1. a`, `   - x`, tab `2. y` gives `1. a`, `- x`, `2. y`. Same on the base; removing a tab takes away more columns than the item moves.
- 142 generated lists with three or more differently indented list kinds get no edit at all now, for example `- a`, blank, `     1. x`, `      . y`, `     2) z`. The host then runs its own Shift+Tab.
- 828: when the directory appears or goes away, reports are refreshed at the next file watcher event. Definition and preview look at the disk each time.
- 830: reports of an open document are refreshed by a watcher event or an edit, as before. Definition and preview read the new file at once.
- 814, open choices: untouched, they need a decision.

DONE
