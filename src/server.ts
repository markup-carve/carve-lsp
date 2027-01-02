#!/usr/bin/env node
import { createHash } from 'node:crypto'
import {
  CodeActionKind,
  CodeActionRequest,
  CodeActionResolveRequest,
  CodeLensRequest,
  CompletionRequest,
  createConnection,
  DefinitionRequest,
  DocumentDiagnosticReportKind,
  type WorkspaceDocumentDiagnosticReport,
  DocumentFormattingRequest,
  DocumentHighlightRequest,
  DocumentLinkRequest,
  DocumentOnTypeFormattingRequest,
  DocumentRangeFormattingRequest,
  DocumentSymbolRequest,
  ExecuteCommandRequest,
  FoldingRangeRequest,
  FileChangeType,
  HoverRequest,
  InlayHintRequest,
  LinkedEditingRangeRequest,
  PrepareRenameRequest,
  ProposedFeatures,
  ReferencesRequest,
  DidChangeConfigurationNotification,
  DidChangeWatchedFilesNotification,
  RenameRequest,
  SemanticTokensBuilder,
  SelectionRangeRequest,
  TextDocuments,
  TextDocumentSyncKind,
  WorkspaceSymbolRequest,
  type Disposable,
  type DocumentSymbol,
  type SymbolInformation,
  type TextEdit,
  LSPErrorCodes,
  ResponseError,
} from 'vscode-languageserver/node.js'
import { TextDocument, type TextDocumentContentChangeEvent } from 'vscode-languageserver-textdocument'
import { encodeTree, format, parse } from './engine.js'
import { fixOptions, type Analysis } from './analyze.js'
import { includesPossible, jobIncludeOptions, lazyIncludeOptions, newAnalysisCaches, type IncludeGate, type OpenDocument } from './analysis-job.js'
import { AnalysisRunner, SupersededError } from './analysis-runner.js'
import { previewHtml, previewMarkdown } from './preview.js'
import { EXPORT_KIND, exportCodeActions, exportSupport, pdfCodeAction, resolveExportAction, type ExportFormat, type ExportSupport, type ExportTarget } from './export-actions.js'
import { exportPdf, readPdfOptions, type PdfOptions } from './pdf-export.js'
import {
  DEFAULT_INCLUDE_SETTINGS,
  folderRootState,
  fsPath,
  readIncludeSettings,
  readWorkspaceTrusted,
  relativeRootPaths,
  type IncludeSettings,
} from './include-settings.js'
import { referencesRequest } from './references-request.js'
import { fileVersion } from './file-version.js'
import { definitionRequest } from './definition-request.js'
import { codeLenses } from './codelens.js'
import { completionAt } from './completion.js'
import { foldingRanges } from './folding.js'
import { continuationEdits, formatDocument, formatRange, listContinuationEdits, listIndentEdits } from './format.js'
import { alignTableCodeAction, alignTablesInDocument, tableAlignmentEdits } from './table-alignment.js'
import { listIndentAnswers } from './list-indent-group.js'
import { listIndentCodeActions } from './list-indent-actions.js'
import { tableConversionCodeActions } from './table-conversion.js'
import { resolveTableEditingAction, tableEditingCodeActions } from './table-editing.js'
import { hoverAt } from './hover.js'
import { migrationCodeActions } from './migration-actions.js'
import { planUpgrade, reviewSummary, upgradeCodeAction, upgradeEdit, UPGRADE_COMMAND, UPGRADE_KIND, wantsUpgrade, type UpgradePlan } from './upgrade-action.js'
import { lintCodeActions } from './lint-actions.js'
import { prepareRenameRequest, renameRequest } from './rename-request.js'
import { DiagnosticScheduler } from './diagnostic-scheduler.js'
import { DependencyIndex, watcherBelow, watcherFor } from './dependencies.js'
import {
  buildSemanticTokens,
  buildSemanticTokensRange,
  semanticTokenModifiers,
  semanticTokenTypes,
  updateSemanticTokens,
} from './semantic.js'
import { warmGrammar } from './grammar-tokens.js'
import { documentLinks } from './document-links.js'
import { documentHighlights } from './document-highlights.js'
import { inlayHints } from './inlay-hints.js'
import { bareListMarkerHints, editedLine } from './list-marker-hints.js'
import { selectionRanges } from './selection.js'
import { WorkspaceIndex } from './workspace-index.js'
import { canonicalFileUri, FileRenameTracker, reindexRenamed } from './file-rename-tracker.js'
import { fileRenameEdits } from './file-rename-links.js'
import { backlinks, generatedNavigation, rebuildImpact, workspaceGraph, type GraphOptions } from './workspace-graph.js'
import { MergedAnchors } from './merged-anchors.js'
import { indexWorkspace } from './workspace-loader.js'
import { existsSync, readFileSync, realpathSync, statSync } from 'node:fs'
import { pathToFileURL } from 'node:url'
import { VersionedCache } from './versioned-cache.js'
import { includeCompletions } from './include-completion.js'
import { carveSection, DEFAULT_CARVE_SETTINGS, mergeCarveSettings, readProjectSection, type CarveSettings } from './settings.js'
import { colonFenceInlayHints, linkedColonFenceRanges } from './colon-fences.js'
import type { AnalysisTextEdit } from './position.js'

const connection = createConnection(ProposedFeatures.all)
// The last line each document was edited on, from didChange ranges. The
// bare-marker hint is scoped to it, since inlay requests carry no cursor.
const editedLines = new Map<string, number>()
const latestAnalysisEdits = new Map<string, AnalysisTextEdit>()
const documents = new TextDocuments({
  create: TextDocument.create,
  update: (document, changes, version) => {
    const line = editedLine(changes)
    if (line === undefined) editedLines.delete(document.uri)
    else editedLines.set(document.uri, line)
    const change = (changes.length === 1 ? changes[0] : undefined) as TextDocumentContentChangeEvent | undefined
    if (change && 'range' in change && change.range) {
      const start = document.offsetAt(change.range.start)
      const end = document.offsetAt(change.range.end)
      latestAnalysisEdits.set(document.uri, { fromVersion: document.version, toVersion: version,
        start, end, text: change.text,
        startPosition: document.positionAt(start), endPosition: document.positionAt(end) })
    } else latestAnalysisEdits.delete(document.uri)
    return TextDocument.update(document, changes, version)
  },
})

let includeSettings: IncludeSettings = DEFAULT_INCLUDE_SETTINGS
// What a relative include root named when the open documents were last analyzed.
let includeRoots = ''
let carveSettings: CarveSettings = DEFAULT_CARVE_SETTINGS
let workspaceTrusted = false
let exportClient: ExportSupport = { createFile: false, resolveEdit: false }
let codeActionDisabledSupport = false
let codeActionResolveEditSupport = false
let documentChangesSupport = false
const upgradePlans = new Map<string, { version: number, plan: Promise<UpgradePlan> }>()

/** The upgrade plan of the document as it is now, and the version it was made from when the client can pin edits to one. */
async function upgradePlan(document: TextDocument): Promise<{ plan: UpgradePlan, version: number | undefined }> {
  const version = document.version
  let cached = upgradePlans.get(document.uri)
  if (cached?.version !== version) {
    cached = { version, plan: planUpgrade(document.getText()) }
    upgradePlans.set(document.uri, cached)
  }
  const plan = await cached.plan
  // A change that arrived while the plan was computed makes it stale: plan the current text instead.
  const current = documents.get(document.uri)
  if (current && current.version !== version) return upgradePlan(current)
  return { plan, version: documentChangesSupport ? version : undefined }
}
let pdfOptions: PdfOptions = {}
let pdfExportCommand = false
let workspaceRoots: string[] = []
// The last `carve` section the client sent; its keys override `.carverc.json` one by one.
let clientCarveSection: Record<string, unknown> | undefined
let semanticTokensRefreshSupported = false
// A client that pulls keeps pulled reports in their own collection, so pushing
// the same findings as well shows each one twice. Pull needs refresh support:
// without it, a change in an included file could never reach the client.
let pullDiagnostics = false
// The result id each open document's last pulled report carried.
const pulledIds = new Map<string, string>()
// Pulls waiting on the debounced run that the client has not cancelled.
const livePulls = new Map<string, number>()
const mainCaches = newAnalysisCaches()
const dependencyIndex = new DependencyIndex()
const workspaceIndex = new WorkspaceIndex()
const semanticBuilders = new Map<string, SemanticTokensBuilder>()
const analysisCache = new VersionedCache<Promise<Analysis>>()
const analysisRunner = new AnalysisRunner({
  workerUrl: new URL('./analysis-worker.js', import.meta.url),
  onFallback: (reason) => connection.console.warn(`Analyzing on the main thread: ${reason}`),
})
let watcherRegistration: Disposable | undefined
let watcherRefresh = Promise.resolve()
let rootWatcherRegistration: Disposable | undefined
let rootWatcherRefresh = Promise.resolve()

function resolveCarveSettings(): CarveSettings {
  return mergeCarveSettings(clientCarveSection, readProjectSection(workspaceRoots) ?? undefined)
}

function sameExtensions(left: readonly string[], right: readonly string[]): boolean {
  return left.length === right.length && left.every((name, index) => name === right[index])
}

/**
 * Say so when a configured `includeRoot` was dropped. A root the client
 * believes is in force but which the server ignored is exactly the kind of
 * silent disagreement §19 containment should never have.
 */
function logIncludeSettings(message: string): void {
  connection.console.warn(message)
}

connection.onInitialize((params) => {
  semanticTokensRefreshSupported = params.capabilities.workspace?.semanticTokens?.refreshSupport === true
  pullDiagnostics = params.capabilities.textDocument?.diagnostic !== undefined
    && params.capabilities.workspace?.diagnostics?.refreshSupport === true
  workspaceTrusted = readWorkspaceTrusted(params.initializationOptions)
  exportClient = exportSupport(params.capabilities)
  codeActionDisabledSupport = params.capabilities.textDocument?.codeAction?.disabledSupport === true
  // A lazy action needs its `data` back on resolve, which `dataSupport` promises separately.
  codeActionResolveEditSupport = params.capabilities.textDocument?.codeAction?.resolveSupport?.properties.includes('edit') === true
    && params.capabilities.textDocument?.codeAction?.dataSupport === true
  documentChangesSupport = params.capabilities.workspace?.workspaceEdit?.documentChanges === true
  // Every folder, not just the first: a multi-root session roots each document
  // at the folder it actually lives in.
  const folders = (params.workspaceFolders ?? []).map((folder) => fsPath(folder.uri))
  const legacyRoot = params.rootUri != null ? fsPath(params.rootUri) : undefined
  workspaceRoots = [...folders, legacyRoot].filter((root): root is string => root !== undefined)
  includeSettings = readIncludeSettings(params.initializationOptions, logIncludeSettings, workspaceRoots)
  includeRoots = folderRootState(includeSettings)
  clientCarveSection = carveSection(params.initializationOptions)
  pdfOptions = readPdfOptions(clientCarveSection)
  pdfExportCommand = clientCarveSection?.pdfExportCommand === true
  carveSettings = resolveCarveSettings()

  return {
    capabilities: {
      textDocumentSync: TextDocumentSyncKind.Incremental,
      documentSymbolProvider: true,
      workspaceSymbolProvider: true,
      workspace: { fileOperations: { willRename: { filters: [{ pattern: { glob: '**/*' } }] }, didRename: { filters: [{ pattern: { glob: '**/*' } }] } } },
      hoverProvider: true,
      codeActionProvider: {
        codeActionKinds: [CodeActionKind.QuickFix, CodeActionKind.SourceFixAll, CodeActionKind.RefactorRewrite, EXPORT_KIND, UPGRADE_KIND],
        resolveProvider: true,
      },
      documentFormattingProvider: true,
      documentRangeFormattingProvider: true,
      documentOnTypeFormattingProvider: { firstTriggerCharacter: '\n' },
      foldingRangeProvider: true,
      definitionProvider: true,
      documentLinkProvider: { resolveProvider: false },
      documentHighlightProvider: true,
      linkedEditingRangeProvider: true,
      selectionRangeProvider: true,
      inlayHintProvider: true,
      executeCommandProvider: { commands: [
        'carve.previewHtml', 'carve.showAst', 'carve.workspaceGraph',
        'carve.backlinks', 'carve.generatedNavigation', 'carve.rebuildImpact',
        'carve.listIndent', UPGRADE_COMMAND, ...(pdfExportCommand ? ['carve.exportPdf'] : []),
      ] },
      referencesProvider: true,
      renameProvider: { prepareProvider: true },
      codeLensProvider: { resolveProvider: false },
      completionProvider: {
        triggerCharacters: [':', '#', '^', '[', '@', '{', '$'],
      },
      semanticTokensProvider: {
        legend: {
          tokenTypes: [...semanticTokenTypes],
          tokenModifiers: [...semanticTokenModifiers],
        },
        full: { delta: true },
        range: true,
      },
      diagnosticProvider: {
        identifier: 'carve',
        interFileDependencies: true,
        workspaceDiagnostics: true,
      },
    },
  }
})

// A client may refuse a registration; the server keeps serving without it.
function warnUnregistered(what: string): (error: unknown) => void {
  return (error) => connection.console.warn(`Could not register ${what}: ${String(error)}`)
}

connection.onInitialized(() => {
  connection.client.register(DidChangeConfigurationNotification.type, undefined)
    .catch(warnUnregistered('configuration change notifications'))
  const loaded = indexWorkspace(workspaceIndex, workspaceRoots)
  if (loaded.truncated) connection.console.warn(`Carve workspace index stopped at ${loaded.files} files / ${loaded.bytes} bytes.`)
  connection.client.register(DidChangeWatchedFilesNotification.type, {
    watchers: [{ globPattern: '**/*.crv' }, { globPattern: '**/.carverc.json' }],
  }).catch(warnUnregistered('file watchers'))
  refreshRootWatchers()
  // Compiling the highlighting grammar takes about half a second; start before the first token request.
  void warmGrammar()
})

connection.onDidChangeConfiguration((change) => {
  const previousExtensions = carveSettings.extensions
  // `settings: null` (sent by vscode-languageclient on any settings change)
  // carries nothing, so it keeps what the client sent before; an object
  // without a `carve` section clears it.
  if (change.settings != null) {
    includeSettings = readIncludeSettings(change.settings, logIncludeSettings, workspaceRoots)
    includeRoots = folderRootState(includeSettings)
    refreshRootWatchers()
    clientCarveSection = carveSection(change.settings)
    pdfOptions = readPdfOptions(clientCarveSection)
  }
  carveSettings = resolveCarveSettings()
  if (semanticTokensRefreshSupported && !sameExtensions(previousExtensions, carveSettings.extensions)) {
    connection.languages.semanticTokens.refresh()
  }
  analysisCache.clear()
  workspaceIndex.touch()
  // Coalesced: a settings change can arrive alongside others, and revalidating
  // every open document synchronously is the same cost this ticket is removing.
  for (const document of documents.all()) diagnostics.schedule(document.uri, document.version)
})

/**
 * Analysis is whole-document, so a burst of keystrokes must produce ONE run
 * rather than one per edit (markup-carve/carve-lsp#68). The scheduler always
 * hands back the newest version, and the document is re-read here, so
 * diagnostics for a superseded version are never published.
 */
const diagnostics = new DiagnosticScheduler({
  run: (uri) => {
    const document = documents.get(uri)
    // Closed between the last edit and the run: nothing to publish, and the
    // close handler has already cleared its diagnostics.
    if (document === undefined) return
    void validate(document)
  },
})

// Open is not a burst, and waiting out a window nobody is typing in is pure
// latency, so it runs straight away.
/** Every open URI of a path, in the order they were opened. */
const openPaths = new Map<string, Set<string>>()

/** The open document at a path, however the client spells its URI. */
function openDocument(file: string): TextDocument | undefined {
  const uri = [...openPaths.get(file) ?? []].at(-1)
  return uri === undefined ? undefined : documents.get(uri)
}

documents.onDidOpen((event) => {
  // The workspace scan or a watcher may have indexed the file under another spelling of its URI.
  const target = fsPath(event.document.uri)
  if (target !== undefined) {
    openPaths.set(target, (openPaths.get(target) ?? new Set()).add(event.document.uri))
  }
  const scanned = target === undefined ? undefined : pathToFileURL(target).href
  if (scanned !== undefined && scanned !== event.document.uri && !documents.get(scanned)) workspaceIndex.remove(scanned)
  latestAnalysisEdits.delete(event.document.uri)
  workspaceIndex.update(event.document.uri, event.document.getText(), event.document.version)
  invalidateIncludedParse(event.document.uri)
  diagnostics.flush(event.document.uri, event.document.version)
  revalidateIncludingDocuments(event.document.uri)
})
documents.onDidChangeContent((event) => {
  workspaceIndex.update(event.document.uri, event.document.getText(), event.document.version)
  diagnostics.schedule(event.document.uri, event.document.version)
  revalidateIncludingDocuments(event.document.uri)
})
documents.onDidClose((event) => {
  latestAnalysisEdits.delete(event.document.uri)
  editedLines.delete(event.document.uri)
  upgradePlans.delete(event.document.uri)
  diagnostics.cancel(event.document.uri)
  pulledIds.delete(event.document.uri)
  // Closing an editor buffer must not make an on-disk workspace document
  // disappear from cross-file navigation.
  const target = fsPath(event.document.uri)
  if (target !== undefined) {
    const uris = openPaths.get(target)
    if (uris?.delete(event.document.uri) && !uris.size) openPaths.delete(target)
  }
  try {
    if (!target) throw new Error('not a file URI')
    if (openDocument(target)) throw new Error('still open under another spelling')
    const saved = canonicalFileUri(event.document.uri)
    if (saved !== event.document.uri) workspaceIndex.remove(event.document.uri)
    workspaceIndex.update(saved, readFileSync(target, 'utf8'), `disk:${fileVersion(statSync(target))}`)
  } catch {
    workspaceIndex.remove(event.document.uri)
  }
  analysisCache.remove(event.document.uri)
  invalidateIncludedParse(event.document.uri)
  semanticBuilders.delete(event.document.uri)
  if (dependencyIndex.remove(event.document.uri)) refreshWatchers()
  if (!pullDiagnostics) connection.sendDiagnostics({ uri: event.document.uri, diagnostics: [] })
  revalidateIncludingDocuments(event.document.uri)
})

const fileRenames = new FileRenameTracker()

connection.workspace.onWillRenameFiles((params) =>
  fileRenameEdits(workspaceIndex, fileRenames.announce(params.files), false, existsSync))
connection.workspace.onDidRenameFiles((params) => {
  const { renames, unannounced } = fileRenames.confirm(params.files)
  // Clients report only the renamed folder, not the files in it.
  reindexRenamed(workspaceIndex, renames, (file) => {
    const document = openDocument(file)
    return document && { uri: document.uri, source: document.getText(), version: document.version }
  }, (file) => {
    try { return { source: readFileSync(file, 'utf8'), version: `disk:${fileVersion(statSync(file))}` } } catch { return undefined }
  })
  const edit = fileRenameEdits(workspaceIndex, unannounced, true, existsSync)
  if (edit) void connection.workspace.applyEdit({ label: 'Update Carve paths after rename', edit })
})

connection.onDidChangeWatchedFiles((params) => {
  const affected = new Set<string>()
  for (const { type, uri } of params.changes) {
    const target = fsPath(uri)
    if (target === undefined) continue
    const change = { type, uri: openDocument(target)?.uri ?? canonicalFileUri(uri) }
    mainCaches.sources.invalidate(target)
    mainCaches.parses.invalidate(target)
    analysisRunner.invalidate(target)
    if (target.endsWith('.carverc.json')) {
      const previousExtensions = carveSettings.extensions
      carveSettings = resolveCarveSettings()
      if (semanticTokensRefreshSupported && !sameExtensions(previousExtensions, carveSettings.extensions)) {
        connection.languages.semanticTokens.refresh()
      }
      analysisCache.clear()
      for (const document of documents.all()) diagnostics.schedule(document.uri, document.version)
    }
    if (change.uri.endsWith('.crv') && !documents.get(change.uri)) {
      if (change.type === FileChangeType.Deleted) workspaceIndex.remove(change.uri)
      else {
        try {
          workspaceIndex.update(change.uri, readFileSync(target, 'utf8'), `disk:${fileVersion(statSync(target))}`)
        } catch { workspaceIndex.remove(change.uri) }
      }
    }
    for (const uri of dependencyIndex.documentsFor(target)) affected.add(uri)
  }
  if (includeRootsChanged()) for (const document of documents.all()) affected.add(document.uri)
  reanalyze(affected)
})

/** A relative include root that appeared or went away turns includes on or off. */
function includeRootsChanged(): boolean {
  const previous = includeRoots
  includeRoots = folderRootState(includeSettings)
  return includeRoots !== previous
}

function reanalyze(affected: ReadonlySet<string>): void {
  if (affected.size) workspaceIndex.touch()
  for (const uri of affected) {
    const document = documents.get(uri)
    if (document) {
      analysisCache.remove(uri)
      void validate(document)
    }
  }
}

connection.onRequest(DocumentSymbolRequest.type, async (params) => {
  const uri = params.textDocument.uri
  const analysis = await currentAnalysis(uri)
  if (!analysis) return []
  return analysis.includedSymbols.length > 0
    ? [...flattenSymbols(analysis.symbols, uri), ...analysis.includedSymbols]
    : analysis.symbols
})

connection.onRequest(WorkspaceSymbolRequest.type, (params) => workspaceIndex.symbols(params.query))

connection.languages.diagnostics.on(async (params, token) => {
  // vscode-languageclient pulls on every change. Waiting for the debounced
  // run turns a burst of pulls into one analysis; a pull the client gives up
  // on (it cancels it on the next change) is answered as cancelled, unanalyzed.
  const uri = params.textDocument.uri
  // Cancelled before dispatch: the token's listener would never fire, and the
  // pull must not count as one that will deliver the next report.
  if (token.isCancellationRequested) throw new ResponseError(LSPErrorCodes.RequestCancelled, 'superseded by a newer change')
  livePulls.set(uri, (livePulls.get(uri) ?? 0) + 1)
  let live = true
  const release = () => {
    if (!live) return
    live = false
    const count = (livePulls.get(uri) ?? 1) - 1
    if (count > 0) livePulls.set(uri, count)
    else livePulls.delete(uri)
  }
  // A cancelled pull no longer counts as one that will deliver the next report.
  const subscription = token.onCancellationRequested(release)
  let analysis: Analysis | undefined
  try {
    // Still live while the run finishes, so that run's publish step sees this
    // pull and sends no refresh. A run that finds it read a stale included
    // buffer queues another; the pull waits for that one too.
    do {
      await diagnostics.settled(uri)
      if (token.isCancellationRequested) throw new ResponseError(LSPErrorCodes.RequestCancelled, 'superseded by a newer change')
      analysis = await currentAnalysis(uri)
    } while (diagnostics.pending(uri))
  } finally {
    subscription.dispose()
    release()
  }
  if (token.isCancellationRequested) throw new ResponseError(LSPErrorCodes.RequestCancelled, 'superseded by a newer change')
  const items = analysis?.diagnostics ?? []
  const resultId = reportId(items)
  if (analysis) pulledIds.set(uri, resultId)
  return params.previousResultId === resultId
    ? { kind: DocumentDiagnosticReportKind.Unchanged, resultId }
    : { kind: DocumentDiagnosticReportKind.Full, resultId, items }
})

// Result ids hash the report itself: a report can change without a new version
// (an included file or a setting changed), so the version cannot stand in.
function reportId(items: unknown[]): string {
  return createHash('sha1').update(JSON.stringify(items)).digest('base64url')
}

// Clients re-pull as soon as a reply arrives, so a reply that is neither
// "unchanged" nor held open turns into a busy loop over the whole workspace.
// Result ids hash the report itself: a diagnostic can depend on any other file,
// so only recomputing tells whether one document's report changed.
const WORKSPACE_DIAGNOSTIC_SETTLE_MS = 300
let reportedGeneration = -1
let reportedIds = new Map<string, string>()
connection.languages.diagnostics.onWorkspace(async (params, token) => {
  const known = new Map(params.previousResultIds.map((previous) => [previous.uri, previous.value]))
  // Hold only a re-pull from a client that already has every current report.
  const uris = new Set([...known.keys(), ...workspaceIndex.uris()])
  const repull = reportedGeneration === workspaceIndex.generation
    && [...uris].every((uri) => known.get(uri) === reportedIds.get(uri))
  if (repull && !token.isCancellationRequested) {
    await new Promise<void>((resolve) => {
      const stop = workspaceIndex.onceChanged(resolve)
      token.onCancellationRequested(() => { stop(); resolve() })
    })
    // A typing burst bumps the generation per keystroke; answer once it settles.
    for (let seen = -1; seen !== workspaceIndex.generation && !token.isCancellationRequested;) {
      seen = workspaceIndex.generation
      await new Promise((resolve) => setTimeout(resolve, WORKSPACE_DIAGNOSTIC_SETTLE_MS))
    }
  }
  reportedGeneration = workspaceIndex.generation
  reportedIds = new Map()
  const current = workspaceIndex.uris()
  const indexed = new Set(current)
  const labels = workspaceIndex.mayInclude ? workspaceIndex.unboundLabelFiles() : new Set<string>()
  const options = labels.size ? graphOptions() : undefined
  const merged = options && new MergedAnchors(workspaceIndex, options.includesFor!, options.canonical, false, options.openUris, undefined, labels)
  // An empty report is what clears a deleted file's old entries in the client.
  const removed = [...known.keys()].filter((uri) => !indexed.has(uri))
    .map((uri): WorkspaceDocumentDiagnosticReport => {
      // Its own id: a recreated file with the old report must not read as unchanged.
      const resultId = `removed:${workspaceIndex.generation}`
      reportedIds.set(uri, resultId)
      return { uri, version: null, kind: DocumentDiagnosticReportKind.Full, resultId, items: [] }
    })
  return {
    items: [...removed, ...current.map((uri): WorkspaceDocumentDiagnosticReport => {
      const items = workspaceIndex.diagnostics(uri, merged)
      const resultId = reportId(items)
      reportedIds.set(uri, resultId)
      return known.get(uri) === resultId
        ? { uri, version: null, kind: DocumentDiagnosticReportKind.Unchanged, resultId }
        : { uri, version: null, kind: DocumentDiagnosticReportKind.Full, resultId, items }
    })],
  }
})

connection.onRequest(DocumentLinkRequest.type, (params) => {
  const document = documents.get(params.textDocument.uri)
  return document ? documentLinks(document.uri, document.getText()) : []
})

connection.onRequest(DocumentHighlightRequest.type, (params) => {
  const document = documents.get(params.textDocument.uri)
  return document ? documentHighlights(document.uri, document.getText(), params.position, workspaceIndex, graphOptions()) : []
})

connection.onRequest(SelectionRangeRequest.type, (params) => {
  const document = documents.get(params.textDocument.uri)
  return document ? selectionRanges(document.uri, document.getText(), params.positions) : []
})

connection.onRequest(InlayHintRequest.type, (params) => {
  if (!carveSettings.inlayHints) return []
  const document = documents.get(params.textDocument.uri)
  if (!document) return []
  const source = document.getText()
  return [
    ...inlayHints(source, params.range),
    ...colonFenceInlayHints(source, params.range),
    ...(carveSettings.bareListMarkerHints ? bareListMarkerHints(source, editedLines.get(document.uri), params.range) : []),
  ]
})

connection.onRequest(LinkedEditingRangeRequest.type, (params) => {
  const document = documents.get(params.textDocument.uri)
  return document ? linkedColonFenceRanges(document.getText(), params.position) : null
})

connection.onRequest(ExecuteCommandRequest.type, async (params) => {
  if (params.command === 'carve.listIndent') return listIndent(params.arguments?.[0])
  const uri = typeof params.arguments?.[0] === 'string' ? params.arguments[0] : undefined
  if (params.command === 'carve.exportPdf') {
    const document = uri ? documents.get(uri) : undefined
    if (!document) return null
    try {
      return await exportPdf(uri!, document.getText(), () => renderExport(document, 'html'), pdfOptions)
    } catch (error) {
      void connection.window.showErrorMessage(`PDF export failed: ${error instanceof Error ? error.message : String(error)}`)
      return null
    }
  }
  if (params.command === UPGRADE_COMMAND) return upgradeCommand(uri, params.arguments?.[1])
  if (params.command === 'carve.workspaceGraph') return workspaceGraph(workspaceIndex, graphOptions())
  if (params.command === 'carve.backlinks') return uri ? backlinks(workspaceIndex, uri, graphOptions()) : []
  if (params.command === 'carve.generatedNavigation') return generatedNavigation(workspaceIndex, uri)
  if (params.command === 'carve.rebuildImpact') return uri ? rebuildImpact(workspaceIndex, uri, graphOptions()) : []
  const document = uri ? documents.get(uri) : undefined
  if (!document) return null
  if (params.command === 'carve.previewHtml') return previewHtml(document.getText(), previewIncludeOptions(document), carveSettings.headingShift)
  if (params.command === 'carve.showAst') return encodeTree(parse(document.getText()))
  return null
})

/**
 * `carve.upgrade` with `[uri]`: rewrites the open document from Carve 0.1 to 0.2
 * as one edit and shows what the upgrade left for a person. A document the
 * upgrade would render differently is not touched. With `[uri, { review }]`
 * (the follow-up of the source action) it only shows that text.
 */
async function upgradeCommand(uri: string | undefined, options: unknown) {
  const review = (options as { review?: unknown } | undefined)?.review
  if (typeof review === 'string') {
    if (review) void connection.window.showWarningMessage(`Carve 0.2 upgrade, left for review:\n${review}`)
    return null
  }
  const document = uri ? documents.get(uri) : undefined
  if (!document) return null
  const { plan, version } = await upgradePlan(document)
  const result = { applied: false, check: plan.check, records: plan.records }
  if (!plan.writable) {
    void connection.window.showWarningMessage(`Not upgraded: Carve 0.2 would render this document differently. Rewrite these lines by hand:\n${reviewSummary(plan)}`)
    return result
  }
  if (plan.edits.length === 0) {
    if (plan.review.length) void connection.window.showWarningMessage(`Nothing to rewrite, but left for review:\n${reviewSummary(plan)}`)
    else void connection.window.showInformationMessage('Nothing to upgrade: Carve 0.2 reads this document as it is.')
    return result
  }
  const applied = (await connection.workspace.applyEdit({ label: 'Upgrade to Carve 0.2', edit: upgradeEdit(document.uri, plan, version) }))?.applied === true
  if (applied && plan.review.length) void connection.window.showWarningMessage(`Upgraded to Carve 0.2. Left for review:\n${reviewSummary(plan, true)}`)
  return { ...result, applied }
}

/**
 * `carve.listIndent` with `{ uri, line, direction }`: the edits for that
 * document, which the host applies (several lines as one undo step), or null
 * when there is nothing to do and the host should run its own Tab. With `lines`
 * instead of `line` it answers a whole selection: one such answer per line.
 */
function listIndent(args: unknown): TextEdit[] | Array<TextEdit[] | null> | null {
  const { uri, line, lines, direction } = (args ?? {}) as { uri?: unknown; line?: unknown; lines?: unknown; direction?: unknown }
  if (typeof uri !== 'string' || (direction !== 'indent' && direction !== 'outdent')) return null
  const document = documents.get(uri)
  if (!document) return null
  if (Array.isArray(lines)) return lines.every(Number.isInteger) ? listIndentAnswers(document.getText(), lines as number[], direction) : null
  return typeof line === 'number' ? listIndentEdits(document.getText(), line, direction) : null
}

connection.onRequest(HoverRequest.type, (params) => {
  const document = documents.get(params.textDocument.uri)
  return document ? hoverAt(document.getText(), params.position, includeOptions(document)) : null
})

connection.onRequest(CodeActionRequest.type, async (params) => {
  const document = documents.get(params.textDocument.uri)
  const planned = document && wantsUpgrade(params.context.only) ? await upgradePlan(document) : null
  const upgrade = planned ? upgradeCodeAction(params.textDocument.uri, planned.plan, codeActionDisabledSupport, planned.version) : null
  return document
    ? [
        ...(upgrade ? [upgrade] : []),
        ...migrationCodeActions(params.textDocument.uri, document.getText(), params.context.diagnostics, fixOptions({
          platforms: carveSettings.platforms, extensions: carveSettings.extensions, upgrade: carveSettings.lintUpgrade, severities: carveSettings.severities,
        }), params.context.only),
        ...lintCodeActions(params.textDocument.uri, document.getText(), params.context.diagnostics),
        ...(!params.context.only || params.context.only.some(kind => CodeActionKind.RefactorRewrite === kind || CodeActionKind.RefactorRewrite.startsWith(kind + '.'))
          ? [alignTableCodeAction(params.textDocument.uri, document.getText(), params.range.start.line),
              ...tableConversionCodeActions(params.textDocument.uri, document.getText(), params.range.start.line),
              ...tableEditingCodeActions(params.textDocument.uri, document.getText(), params.range.start, codeActionResolveEditSupport),
              ...listIndentCodeActions(params.textDocument.uri, document.getText(), params.range.start.line)].filter(action => action !== null)
          : []),
        ...(carveSettings.exportActions ? exportCodeActions(params.textDocument.uri, exportClient, params.context.only, (format) => renderExport(document, format), exportTargetState) : []),
        ...(carveSettings.exportActions && pdfExportCommand ? [pdfCodeAction(params.textDocument.uri, params.context.only)].filter(action => action !== null) : []),
      ]
    : []
})

connection.onRequest(CodeActionResolveRequest.type, (action) =>
  resolveTableEditingAction(action, uri => documents.get(uri)?.getText() ?? null) ?? resolveExportAction(action, (uri, format) => {
    const document = documents.get(uri)
    return document ? renderExport(document, format) : null
  }, exportTargetState),
)

function exportTargetState(target: string): ExportTarget {
  const path = fsPath(target)
  return { onDisk: path !== undefined && existsSync(path), openText: documents.get(target)?.getText() }
}

function renderExport(document: TextDocument, format: ExportFormat): string {
  const includes = previewIncludeOptions(document)
  return format === 'html'
    ? previewHtml(document.getText(), includes, carveSettings.headingShift)
    : previewMarkdown(document.getText(), includes, carveSettings.headingShift)
}

connection.onRequest(CompletionRequest.type, (params) => {
  const document = documents.get(params.textDocument.uri)
  return document
    ? [
        ...includeCompletions(document.getText(), params.position, includeOptions(document)),
        ...completionAt(document.getText(), params.position, { workspaceTokens: workspaceIndex.tokens(), includes: includeOptions(document) }),
      ]
    : []
})

connection.onRequest(DocumentFormattingRequest.type, (params) => {
  const document = documents.get(params.textDocument.uri)
  if (!document) return []
  const text = document.getText()
  const formatted = carveSettings.formatter === 'migration'
    ? format(text, { alignTables: carveSettings.formatAlignTables === true })
    : formatDocument(carveSettings.formatAlignTables ? alignTablesInDocument(text) : text)
  if (formatted === text) return []
  return [
    {
      range: { start: document.positionAt(0), end: document.positionAt(text.length) },
      newText: formatted,
    },
  ]
})

connection.onRequest(DocumentRangeFormattingRequest.type, (params) => {
  const document = documents.get(params.textDocument.uri)
  if (!document) return []
  const text = document.getText()
  const first = params.range.start.line
  // The end is exclusive: a selection that stops before a line's first character does not hold that line.
  const last = params.range.end.character === 0 && params.range.end.line > first ? params.range.end.line - 1 : params.range.end.line
  if (carveSettings.formatAlignTables) {
    const edits = tableAlignmentEdits(text, first, last)
    if (edits.length > 0) {
      const firstLine = Math.min(first, ...edits.map(edit => edit.startLine))
      const lastLine = Math.max(last, ...edits.map(edit => edit.endLine))
      const lines = text.replace(/\r\n?/g, '\n').split('\n')
      return [{
        range: { start: { line: firstLine, character: 0 }, end: { line: lastLine, character: (lines[lastLine] ?? '').length } },
        newText: formatRange(alignTablesInDocument(text), firstLine, lastLine),
      }]
    }
  }
  const newText = formatRange(text, first, last)
  const lines = text.replace(/\r\n?/g, '\n').split('\n')
  return [{
    range: {
      start: { line: first, character: 0 },
      end: { line: last, character: (lines[last] ?? '').length },
    },
    newText,
  }]
})

connection.onRequest(DocumentOnTypeFormattingRequest.type, (params) => {
  if (params.ch !== '\n') return []
  const document = documents.get(params.textDocument.uri)
  if (!document) return []
  const list = listContinuationEdits(document.getText(), params.position)
  if (list) return list
  const continuation = continuationEdits(document.getText(), params.position)
  const aligned = carveSettings.formatAlignTables
    ? tableAlignmentEdits(document.getText(), Math.max(0, params.position.line - 1), Math.max(0, params.position.line - 1))
      .map(edit => edit.textEdit)
      .filter(edit => !continuation.some(next =>
        next.range.start.line >= edit.range.start.line && next.range.start.line <= edit.range.end.line))
    : []
  return [...aligned, ...continuation]
})

connection.onRequest(FoldingRangeRequest.type, (params) => {
  const document = documents.get(params.textDocument.uri)
  return document ? foldingRanges(document.getText()) : []
})

connection.onRequest(PrepareRenameRequest.type, (params) => {
  const document = documents.get(params.textDocument.uri)
  if (!document) return null
  const source = document.getText()
  return prepareRenameRequest(workspaceIndex, document.uri, source, params.position, renameIncludeOptions(document, source), graphOptions())
})

connection.onRequest(RenameRequest.type, (params) => {
  const document = documents.get(params.textDocument.uri)
  if (!document) return null
  const source = document.getText()
  return renameRequest(workspaceIndex, document.uri, source, params.position, params.newName, renameIncludeOptions(document, source), graphOptions().includesFor, canonicalUri, documents.keys())
})

// Rename merges includes only for text that holds a directive; skip collecting the open buffers otherwise.
function renameIncludeOptions(document: TextDocument, source: string) {
  return source.includes('{{') ? includeOptions(document) : undefined
}

connection.onRequest(CodeLensRequest.type, (params) => {
  const document = documents.get(params.textDocument.uri)
  return document ? codeLenses(document.getText()) : []
})

connection.onRequest(DefinitionRequest.type, (params) => {
  const document = documents.get(params.textDocument.uri)
  if (!document) return null
  const options = graphOptions()
  return definitionRequest(workspaceIndex, document.uri, document.getText(), params.position, includeOptions(document),
    options.canonical, options.openUris, options.includesFor)
})

connection.onRequest(ReferencesRequest.type, (params) => {
  const document = documents.get(params.textDocument.uri)
  if (!document) return null
  // One snapshot of the open buffers serves every file the request merges; the last buffer for a path wins, as in
  // the include resolver (`openDocumentsByPath`).
  const gate = includeGate()
  const buffers = new Map<string, { uri: string, source: string }>()
  if (gate.openDocuments.length > 0) {
    for (const open of documents.all()) buffers.set(canonicalUri(open.uri), { uri: open.uri, source: open.getText() })
  }
  return referencesRequest(workspaceIndex, document.uri, document.getText(), params.position, params.context, includeOptions(document), {
    includesFor: (uri) => jobIncludeOptions(uri, gate, mainCaches, false),
    canonical: canonicalUri,
    buffer: (canonical) => buffers.get(canonical),
  })
})

// A file opened through a symlink and the real path a merge reads are one file.
function canonicalUri(uri: string): string {
  const path = fsPath(uri)
  if (!path) return uri
  try {
    return pathToFileURL(realpathSync(path)).toString()
  } catch {
    return uri
  }
}

connection.languages.semanticTokens.on((params) => {
  const document = documents.get(params.textDocument.uri)
  if (!document) return { data: [] }
  const builder = new SemanticTokensBuilder()
  semanticBuilders.set(document.uri, builder)
  return buildSemanticTokens(document.getText(), builder, { extensions: carveSettings.extensions })
})

connection.languages.semanticTokens.onDelta((params) => {
  const document = documents.get(params.textDocument.uri)
  if (!document) return { data: [] }
  const builder = semanticBuilders.get(document.uri) ?? new SemanticTokensBuilder()
  semanticBuilders.set(document.uri, builder)
  return updateSemanticTokens(document.getText(), builder, params.previousResultId, { extensions: carveSettings.extensions })
})

connection.languages.semanticTokens.onRange((params) => {
  const document = documents.get(params.textDocument.uri)
  return document
    ? buildSemanticTokensRange(document.getText(), params.range.start.line, params.range.end.line, { extensions: carveSettings.extensions })
    : { data: [] }
})

async function validate(document: TextDocument): Promise<void> {
  const pending = analysisFor(document)
  let analysis: Analysis
  try {
    analysis = await pending
  } catch (error) {
    if (!(error instanceof SupersededError)) connection.console.error(`Analysis of ${document.uri} failed: ${String(error)}`)
    return
  }
  // Edited, closed or invalidated (settings, an included file) while it ran:
  // the replacement has its own run.
  if (!stillCurrent(document, pending)) return
  if (readStaleBuffers(pending, analysis.dependencies)) {
    analysisCache.remove(document.uri)
    diagnostics.schedule(document.uri, document.version)
    return
  }
  const changed = dependencyIndex.update(
    document.uri,
    analysis.dependencies.flatMap((dependency) =>
      dependency.watch === undefined ? [] : [dependency.watch],
    ),
  )
  if (changed) refreshWatchers()
  if (!pullDiagnostics) {
    connection.sendDiagnostics({
      uri: document.uri,
      diagnostics: analysis.diagnostics,
    })
    return
  }
  // The client pulls on its own edits and on open; ask it to re-pull only when
  // a report it already holds changed under it (an included file, a setting).
  // A pull waiting on this run will carry the new report itself.
  const pulled = pulledIds.get(document.uri)
  if (pulled !== undefined && !livePulls.has(document.uri) && pulled !== reportId(analysis.diagnostics)) {
    connection.languages.diagnostics.refresh()
  }
}

function analysisFor(document: TextDocument): Promise<Analysis> {
  const { uri, version } = document
  const cached = analysisCache.get(uri, version)
  if (cached) return cached
  const source = document.getText()
  // Buffers are copied into the job, so only for text that can include at all.
  const gate = includeGate(source.includes('{{'))
  const analysis = analysisRunner.analyze({
    uri,
    source,
    version,
    edit: latestAnalysisEdits.get(uri),
    lint: {
      platforms: carveSettings.platforms,
      extensions: carveSettings.extensions,
      upgrade: carveSettings.lintUpgrade,
      severities: carveSettings.severities,
    },
    includeGate: gate,
  })
  analysisCache.set(uri, version, analysis)
  bufferVersions.set(analysis, new Map(gate.openDocuments.map((open) => [open.path, open.version])))
  analysis.catch(() => {
    if (analysisCache.get(uri, version) === analysis) analysisCache.remove(uri)
  })
  return analysis
}

/** The analysis of the newest version of `uri`; undefined once it is closed. */
async function currentAnalysis(uri: string): Promise<Analysis | undefined> {
  for (;;) {
    const document = documents.get(uri)
    if (!document) return undefined
    const pending = analysisFor(document)
    try {
      const analysis = await pending
      if (stillCurrent(document, pending)) return analysis
    } catch (error) {
      if (!(error instanceof SupersededError)) throw error
    }
  }
}

function stillCurrent(document: TextDocument, analysis: Promise<Analysis>): boolean {
  return documents.get(document.uri)?.version === document.version
    && analysisCache.get(document.uri, document.version) === analysis
}

// The open-buffer versions each analysis read its includes from.
const bufferVersions = new WeakMap<Promise<Analysis>, Map<string, number>>()

/**
 * Did an included buffer open, change or close while `analysis` ran? Its
 * dependencies are recorded only once it resolves, so such a change could not
 * have scheduled a new run of this document.
 */
function readStaleBuffers(analysis: Promise<Analysis>, dependencies: Analysis['dependencies']): boolean {
  const read = bufferVersions.get(analysis)
  if (!read || !dependencies.some((dependency) => dependency.resolved)) return false
  const now = new Map(openDocumentsByPath().map((open) => [open.path, open.version]))
  return dependencies.some((dependency) => dependency.resolved && read.get(dependency.id) !== now.get(dependency.id))
}

function includeGate(withBuffers = true): IncludeGate {
  // Keeps a root that has appeared; a worker only gets a copy of the settings.
  folderRootState(includeSettings)
  return {
    settings: includeSettings,
    workspaceTrusted,
    workspaceRoots,
    openDocuments: withBuffers && includesPossible(includeSettings, workspaceTrusted) ? openDocumentsByPath() : [],
  }
}

function openDocumentsByPath(): OpenDocument[] {
  const open: OpenDocument[] = []
  for (const document of documents.all()) {
    const target = fsPath(document.uri)
    if (!target) continue
    try { open.push({ path: realpathSync(target), source: document.getText(), version: document.version }) } catch { /* no disk identity */ }
  }
  return open
}

// One include gate serves every file a graph request merges, built only once a document can include. Real paths are
// memoized for the one request only: a symlink can be retargeted without any indexed source changing.
function isFile(uri: string): boolean {
  // An overlong name or a link loop throws too, and is no file either.
  try { return statSync(fsPath(uri) ?? '').isFile() } catch { return false }
}

function graphOptions(): GraphOptions {
  const canonical = new Map<string, string>()
  return {
    exists: isFile,
    openUris: documents.keys(), includesFor: lazyIncludeOptions(() => includeGate(), mainCaches),
    canonical: (uri) => {
      let real = canonical.get(uri)
      if (real === undefined) canonical.set(uri, real = canonicalUri(uri))
      return real
    },
  }
}

function includeOptions(document: TextDocument) {
  return jobIncludeOptions(document.uri, includeGate(), mainCaches, false)
}

function previewIncludeOptions(document: TextDocument) {
  return jobIncludeOptions(document.uri, includeGate(), mainCaches, true)
}

function invalidateIncludedParse(uri: string): void {
  const target = fsPath(uri)
  if (!target) return
  let canonical: string
  try { canonical = realpathSync(target) } catch { return }
  mainCaches.parses.invalidate(canonical)
  analysisRunner.invalidate(canonical)
}

function revalidateIncludingDocuments(uri: string): void {
  const target = fsPath(uri)
  if (!target) return
  let canonical: string
  try { canonical = realpathSync(target) } catch { return }
  for (const parentUri of dependencyIndex.documentsFor(canonical)) {
    if (parentUri === uri) continue
    const parent = documents.get(parentUri)
    if (!parent) continue
    analysisCache.remove(parentUri)
    diagnostics.schedule(parentUri, parent.version)
  }
}

function refreshWatchers(): void {
  const paths = dependencyIndex.watchedPaths()
  watcherRefresh = watcherRefresh.then(async () => {
    watcherRegistration?.dispose()
    watcherRegistration = undefined
    if (paths.length === 0) return
    watcherRegistration = await connection.client.register(DidChangeWatchedFilesNotification.type, {
      watchers: paths.map(watcherFor),
    })
  }).catch((error: unknown) => {
    connection.console.warn(`Could not register include watchers: ${String(error)}`)
  })
}

/** Watches the relative include roots themselves: with none of them there, no file in one is watched either. */
function refreshRootWatchers(): void {
  const watchers = includesPossible(includeSettings, workspaceTrusted)
    ? relativeRootPaths(includeSettings).map(({ folder, target }) => watcherBelow(folder, target))
    : []
  rootWatcherRefresh = rootWatcherRefresh.then(async () => {
    const registration = watchers.length > 0
      ? await connection.client.register(DidChangeWatchedFilesNotification.type, { watchers })
      : undefined
    rootWatcherRegistration?.dispose()
    rootWatcherRegistration = registration
    // One may have come or gone before the client was watching.
    if (includeRootsChanged()) reanalyze(new Set(documents.all().map((document) => document.uri)))
  }).catch(warnUnregistered('include root watchers'))
}

function flattenSymbols(symbols: DocumentSymbol[], uri: string): SymbolInformation[] {
  const result: SymbolInformation[] = []
  const visit = (items: DocumentSymbol[], containerName?: string): void => {
    for (const symbol of items) {
      result.push({
        name: symbol.name,
        kind: symbol.kind,
        location: { uri, range: symbol.range },
        ...(containerName === undefined ? {} : { containerName }),
      })
      visit(symbol.children ?? [], symbol.name)
    }
  }
  visit(symbols)
  return result
}

documents.listen(connection)
connection.listen()
