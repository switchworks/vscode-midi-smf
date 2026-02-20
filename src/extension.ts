import * as vscode from 'vscode';
import { parseMidi, writeMidi, MidiData, MidiEvent } from 'midi-file';
import { rawToEditor, editorToRaw, convertToFormat1, EditorEvent, NoteEditorEvent, PassthroughEditorEvent } from './converter';

// ---------------------------------------------------------------------------
// MidiDocument
// ---------------------------------------------------------------------------

class MidiDocument implements vscode.CustomDocument {
  readonly uri: vscode.Uri;
  parseError: string | null;  // null = 正常, string = エラーメッセージ
  wasFormat0: boolean;        // 開いた時点で Format 0 だったか（変換済み通知用）
  rawData: MidiData;
  editorEvents: EditorEvent[][];

  private _undoStack: Uint8Array[] = [];
  private _redoStack: Uint8Array[] = [];

  private constructor(uri: vscode.Uri, rawData: MidiData, parseError: string | null = null, wasFormat0 = false) {
    this.uri        = uri;
    this.rawData    = rawData;
    this.parseError = parseError;
    this.wasFormat0 = wasFormat0;
    this.editorEvents = parseError ? [] : rawToEditor(rawData.tracks);
  }

  static async create(uri: vscode.Uri): Promise<MidiDocument> {
    const bytes = await vscode.workspace.fs.readFile(uri);
    try {
      const parsed     = parseMidi(Buffer.from(bytes));
      const wasFormat0 = parsed.header.format === 0 && parsed.tracks.length === 1;
      const rawData    = convertToFormat1(parsed);
      return new MidiDocument(uri, rawData, null, wasFormat0);
    } catch (e) {
      const msg = e instanceof Error ? e.message : String(e);
      // エラー状態のドキュメントを返す（空の MidiData をプレースホルダーとして使用）
      const empty: MidiData = { header: { format: 1, numTracks: 0, ticksPerBeat: 480 }, tracks: [] };
      return new MidiDocument(uri, empty, msg);
    }
  }

  toBytes(): Uint8Array {
    if (this.parseError) { throw new Error('parseError 状態では保存できません'); }
    const rawTracks = editorToRaw(this.editorEvents);
    return new Uint8Array(writeMidi({ ...this.rawData, tracks: rawTracks }));
  }

  pushUndo(): void {
    this._undoStack.push(this.toBytes());
    this._redoStack = [];
  }

  undo(): void {
    const prev = this._undoStack.pop();
    if (!prev) { return; }
    this._redoStack.push(this.toBytes());
    this.rawData = parseMidi(Buffer.from(prev));
    this.editorEvents = rawToEditor(this.rawData.tracks);
  }

  redo(): void {
    const next = this._redoStack.pop();
    if (!next) { return; }
    this._undoStack.push(this.toBytes());
    this.rawData = parseMidi(Buffer.from(next));
    this.editorEvents = rawToEditor(this.rawData.tracks);
  }

  dispose(): void {}
}

// ---------------------------------------------------------------------------
// applyEdit: Webview からの編集メッセージをドキュメントに適用する
// ---------------------------------------------------------------------------

type EditMessage = {
  type: 'edit';
  trackIdx: number;
  eventIdx: number;
  field: 'noteNumber' | 'velocity' | 'gate' | 'channel' |
         'controllerType' | 'controllerValue' | 'programNumber' |
         'pitchBendValue'  | 'aftertouchValue' |
         'noteAftNote'     | 'noteAftAmount';
  value: string;
};

type CopyMessage = {
  type: 'copy';
  trackIdx: number;
  lo: number;
  hi: number;
};

type PasteMessage = {
  type: 'paste';
  trackIdx: number;
  afterEventIdx: number;
};

type DeleteRowsMessage = {
  type: 'deleteRows';
  trackIdx: number;
  lo: number;
  hi: number;
};

type AddTrackMessage = {
  type: 'addTrack';
  trackIdx: number;  // このインデックスの直後に挿入
};

type MoveTrackMessage = {
  type: 'moveTrack';
  trackIdx: number;
  direction: 'up' | 'down';
};

type DeleteTrackMessage = {
  type: 'deleteTrack';
  trackIdx: number;
};

function applyEdit(document: MidiDocument, msg: EditMessage): boolean {
  const event = document.editorEvents[msg.trackIdx]?.[msg.eventIdx];
  if (!event) { return false; }

  const num = parseInt(msg.value, 10);
  if (isNaN(num)) { return false; }

  if (event.kind === 'note') {
    const note = event as NoteEditorEvent;
    switch (msg.field) {
      case 'noteNumber': note.noteNumber = Math.max(0,  Math.min(127, num));    break;
      case 'velocity':   note.velocity   = Math.max(0,  Math.min(127, num));    break;
      case 'gate':       note.gate       = Math.max(0,  num);                   break;
      case 'channel':    note.channel    = Math.max(0,  Math.min(15, num - 1)); break;
      default: return false;
    }
    return true;
  }

  if (event.kind === 'passthrough') {
    // eslint-disable-next-line @typescript-eslint/no-explicit-any
    const raw = event.raw as any;
    switch (msg.field) {
      case 'controllerType':  raw.controllerType = Math.max(0,     Math.min(127,  num)); break;
      case 'controllerValue': raw.value          = Math.max(0,     Math.min(127,  num)); break;
      case 'programNumber':   raw.programNumber  = Math.max(0,     Math.min(127,  num)); break;
      case 'pitchBendValue':  raw.value          = Math.max(-8192, Math.min(8191, num)); break;
      case 'aftertouchValue': raw.value          = Math.max(0,     Math.min(127,  num)); break;
      case 'noteAftNote':     raw.noteNumber     = Math.max(0,     Math.min(127,  num)); break;
      case 'noteAftAmount':   raw.amount         = Math.max(0,     Math.min(127,  num)); break;
      default: return false;
    }
    return true;
  }

  return false;
}

// ---------------------------------------------------------------------------
// MidiEditorProvider
// ---------------------------------------------------------------------------

class MidiEditorProvider implements vscode.CustomEditorProvider<MidiDocument> {

  private static readonly viewType = 'midiEditor.eventList';

  // VSCode の Undo/Redo に統合するためのイベントエミッター
  private readonly _onDidChangeCustomDocument =
    new vscode.EventEmitter<vscode.CustomDocumentEditEvent<MidiDocument>>();
  readonly onDidChangeCustomDocument = this._onDidChangeCustomDocument.event;

  constructor(private readonly _context: vscode.ExtensionContext) {}

  static register(context: vscode.ExtensionContext): vscode.Disposable {
    return vscode.window.registerCustomEditorProvider(
      MidiEditorProvider.viewType,
      new MidiEditorProvider(context),
      { supportsMultipleEditorsPerDocument: false }
    );
  }

  async openCustomDocument(uri: vscode.Uri): Promise<MidiDocument> {
    const doc = await MidiDocument.create(uri);
    if (doc.parseError) {
      vscode.window.showErrorMessage(
        `MIDI ファイルの読み込みに失敗しました: ${doc.parseError}`
      );
    } else if (doc.wasFormat0) {
      vscode.window.showInformationMessage(
        'このファイルは Format 0 です。Format 1 に変換して開きました。保存時も Format 1 で書き出されます。'
      );
    }
    return doc;
  }

  async resolveCustomEditor(
    document: MidiDocument,
    webviewPanel: vscode.WebviewPanel
  ): Promise<void> {
    webviewPanel.iconPath = {
      light: vscode.Uri.joinPath(this._context.extensionUri, 'images', 'tab-icon-light.svg'),
      dark:  vscode.Uri.joinPath(this._context.extensionUri, 'images', 'tab-icon-dark.svg'),
    };
    webviewPanel.webview.options = { enableScripts: true };
    webviewPanel.webview.html = getWebviewContent();

    const sendUpdate = () => {
      webviewPanel.webview.postMessage({
        type: 'update',
        tracks: document.editorEvents,
      });
    };

    webviewPanel.webview.onDidReceiveMessage(async msg => {
      switch (msg.type) {

        case 'ready':
          if (document.parseError) {
            webviewPanel.webview.postMessage({
              type:    'error',
              message: document.parseError,
            });
          } else {
            webviewPanel.webview.postMessage({
              type:   'init',
              format: document.rawData.header.format,
              ppq:    document.rawData.header.ticksPerBeat ?? 480,
              tracks: document.editorEvents,
            });
          }
          break;

        case 'edit': {
          document.pushUndo();
          const ok = applyEdit(document, msg as EditMessage);
          if (!ok) { break; }

          this._onDidChangeCustomDocument.fire({
            document,
            undo: () => { document.undo(); sendUpdate(); },
            redo: () => { document.redo(); sendUpdate(); },
          });

          sendUpdate();
          break;
        }

        // ── コピー: 選択行を JSON 化してクリップボードへ ──────────
        case 'copy': {
          const cm = msg as CopyMessage;
          const track = document.editorEvents[cm.trackIdx];
          if (!track) { break; }
          const lo = Math.max(0, cm.lo);
          const hi = Math.min(track.length - 1, cm.hi);
          await vscode.env.clipboard.writeText(JSON.stringify(track.slice(lo, hi + 1)));
          break;
        }

        // ── ペースト: クリップボードから読んで afterEventIdx の次に挿入 ──
        case 'paste': {
          const pm = msg as PasteMessage;
          const text = await vscode.env.clipboard.readText();
          let events: EditorEvent[];
          try {
            const parsed = JSON.parse(text);
            if (!Array.isArray(parsed) ||
                !parsed.every((e: any) => e.kind === 'note' || e.kind === 'passthrough')) {
              break;
            }
            events = parsed as EditorEvent[];
          } catch { break; }
          if (events.length === 0) { break; }

          const track = document.editorEvents[pm.trackIdx];
          if (!track) { break; }

          // 挿入先の絶対 tick を基準に全イベントの absoluteTick をシフト
          const afterIdx  = Math.min(pm.afterEventIdx, track.length - 1);
          const insertTick = afterIdx >= 0 && track[afterIdx]
            ? track[afterIdx].absoluteTick : 0;
          const minTick = Math.min(...events.map(e => e.absoluteTick));

          const shifted: EditorEvent[] = events.map((e, i) => {
            const newAbs   = insertTick + (e.absoluteTick - minTick);
            const prevAbs  = i === 0 ? insertTick
              : insertTick + (events[i - 1].absoluteTick - minTick);
            const newDelta = newAbs - prevAbs;
            if (e.kind === 'note') {
              return { ...e, absoluteTick: newAbs, deltaTime: newDelta } as NoteEditorEvent;
            } else {
              return {
                kind: 'passthrough' as const,
                absoluteTick: newAbs,
                raw: { ...(e.raw as any), deltaTime: newDelta } as MidiEvent,
              } as PassthroughEditorEvent;
            }
          });

          document.pushUndo();
          track.splice(afterIdx + 1, 0, ...shifted);

          this._onDidChangeCustomDocument.fire({
            document,
            undo: () => { document.undo(); sendUpdate(); },
            redo: () => { document.redo(); sendUpdate(); },
          });

          // ペースト後はカーソルを挿入した先頭行へ移動
          webviewPanel.webview.postMessage({
            type:      'update',
            tracks:    document.editorEvents,
            cursorRow: afterIdx + 1,
          });
          break;
        }

        // ── 行削除: 選択範囲 [lo, hi] を削除 ──────────────────────
        case 'deleteRows': {
          const dm = msg as DeleteRowsMessage;
          const track = document.editorEvents[dm.trackIdx];
          if (!track || track.length === 0) { break; }
          const lo = Math.max(0, dm.lo);
          const hi = Math.min(track.length - 1, dm.hi);

          document.pushUndo();
          track.splice(lo, hi - lo + 1);

          this._onDidChangeCustomDocument.fire({
            document,
            undo: () => { document.undo(); sendUpdate(); },
            redo: () => { document.redo(); sendUpdate(); },
          });

          // 削除後のカーソルは削除した先頭位置（末尾を超えないよう調整）
          const newCursor = Math.max(0, Math.min(lo, track.length - 1));
          webviewPanel.webview.postMessage({
            type:      'update',
            tracks:    document.editorEvents,
            cursorRow: newCursor,
          });
          break;
        }

        // ── トラック追加: menuTargetIdx の直後に空トラックを挿入 ──
        case 'addTrack': {
          const am = msg as AddTrackMessage;
          const newTrack: EditorEvent[] = [{
            kind: 'passthrough',
            absoluteTick: 0,
            raw: { deltaTime: 0, meta: true, type: 'endOfTrack' } as MidiEvent,
          } as PassthroughEditorEvent];
          document.pushUndo();
          document.editorEvents.splice(am.trackIdx + 1, 0, newTrack);
          document.rawData.header.numTracks = document.editorEvents.length;
          this._onDidChangeCustomDocument.fire({
            document,
            undo: () => { document.undo(); sendUpdate(); },
            redo: () => { document.redo(); sendUpdate(); },
          });
          webviewPanel.webview.postMessage({
            type:        'update',
            tracks:      document.editorEvents,
            selectTrack: am.trackIdx + 1,
          });
          break;
        }

        // ── トラック移動: 上下の隣トラックと入れ替え ──────────────
        case 'moveTrack': {
          const mm = msg as MoveTrackMessage;
          const tracks = document.editorEvents;
          const from = mm.trackIdx;
          const to   = mm.direction === 'up' ? from - 1 : from + 1;
          if (to < 0 || to >= tracks.length) { break; }
          document.pushUndo();
          [tracks[from], tracks[to]] = [tracks[to], tracks[from]];
          this._onDidChangeCustomDocument.fire({
            document,
            undo: () => { document.undo(); sendUpdate(); },
            redo: () => { document.redo(); sendUpdate(); },
          });
          webviewPanel.webview.postMessage({
            type:        'update',
            tracks:      document.editorEvents,
            selectTrack: to,
          });
          break;
        }

        // ── トラック削除: M トラックは webview 側で弾くが念のため ──
        case 'deleteTrack': {
          const dtm = msg as DeleteTrackMessage;
          const tracks = document.editorEvents;
          if (dtm.trackIdx < 0 || dtm.trackIdx >= tracks.length) { break; }
          document.pushUndo();
          tracks.splice(dtm.trackIdx, 1);
          document.rawData.header.numTracks = tracks.length;
          this._onDidChangeCustomDocument.fire({
            document,
            undo: () => { document.undo(); sendUpdate(); },
            redo: () => { document.redo(); sendUpdate(); },
          });
          const newSelect = Math.max(0, Math.min(dtm.trackIdx, tracks.length - 1));
          webviewPanel.webview.postMessage({
            type:        'update',
            tracks:      document.editorEvents,
            selectTrack: newSelect,
          });
          break;
        }
      }
    });
  }

  async saveCustomDocument(document: MidiDocument): Promise<void> {
    if (document.parseError) {
      vscode.window.showErrorMessage('解析エラーのあるファイルは保存できません。');
      return;
    }
    await vscode.workspace.fs.writeFile(document.uri, document.toBytes());
  }

  async saveCustomDocumentAs(document: MidiDocument, dest: vscode.Uri): Promise<void> {
    if (document.parseError) {
      vscode.window.showErrorMessage('解析エラーのあるファイルは保存できません。');
      return;
    }
    await vscode.workspace.fs.writeFile(dest, document.toBytes());
  }

  async revertCustomDocument(document: MidiDocument): Promise<void> {
    const fresh = await MidiDocument.create(document.uri);
    document.rawData      = fresh.rawData;
    document.editorEvents = fresh.editorEvents;
    document.parseError   = fresh.parseError;
  }

  async backupCustomDocument(
    document: MidiDocument,
    ctx: vscode.CustomDocumentBackupContext
  ): Promise<vscode.CustomDocumentBackup> {
    if (!document.parseError) {
      await vscode.workspace.fs.writeFile(ctx.destination, document.toBytes());
    }
    return {
      id:     ctx.destination.toString(),
      delete: () => vscode.workspace.fs.delete(ctx.destination),
    };
  }
}

// ---------------------------------------------------------------------------
// Webview HTML
// ---------------------------------------------------------------------------

function getWebviewContent(): string {
  return /* html */`<!DOCTYPE html>
<html lang="ja">
<head>
<meta charset="UTF-8">
<meta http-equiv="Content-Security-Policy"
  content="default-src 'none'; style-src 'unsafe-inline'; script-src 'unsafe-inline';">
<style>
  *, *::before, *::after { box-sizing: border-box; }

  body {
    margin: 0; padding: 0;
    height: 100vh; overflow: hidden;
    display: flex; flex-direction: column;
    background: var(--vscode-editor-background);
    color: var(--vscode-editor-foreground);
    font-family: var(--vscode-font-family);
    font-size: var(--vscode-font-size);
  }

  #container { display: flex; flex: 1; overflow: hidden; }

  /* ── 左ペイン ── */
  #left-pane {
    width: 120px; flex-shrink: 0;
    display: flex; flex-direction: column;
    background: var(--vscode-sideBar-background);
    border-right: 1px solid var(--vscode-sideBar-border, var(--vscode-panel-border));
    overflow-y: auto;
  }
  #meta-info {
    padding: 6px 8px; font-size: 11px; line-height: 1.6;
    color: var(--vscode-descriptionForeground);
    border-bottom: 1px solid var(--vscode-sideBar-border, var(--vscode-panel-border));
    user-select: none;
  }
  .track-item {
    display: flex; align-items: center;
    padding: 5px 8px; cursor: pointer; font-size: 12px;
    user-select: none;
  }
  .track-item:hover  { background: var(--vscode-list-hoverBackground); }
  .track-item.active {
    background: var(--vscode-list-activeSelectionBackground);
    color:      var(--vscode-list-activeSelectionForeground);
  }
  .track-label {
    flex: 1; overflow: hidden; text-overflow: ellipsis; white-space: nowrap;
  }
  .track-menu-btn {
    flex-shrink: 0; padding: 0 3px; margin-left: 2px;
    color: var(--vscode-descriptionForeground); opacity: 0.5;
    cursor: pointer; font-size: 13px; letter-spacing: -1px;
    border-radius: 3px;
  }
  .track-menu-btn:hover { opacity: 1; background: var(--vscode-toolbar-hoverBackground); }
  .track-item.active .track-menu-btn { opacity: 0.75; }

  /* ── トラックドロップダウンメニュー ── */
  .track-dropdown, .filter-dropdown {
    position: fixed; z-index: 200;
    min-width: 130px; padding: 4px 0;
    background: var(--vscode-menu-background, var(--vscode-sideBar-background));
    border: 1px solid var(--vscode-menu-border, var(--vscode-panel-border));
    border-radius: 4px;
    box-shadow: 0 3px 10px rgba(0,0,0,0.35);
  }
  .track-dropdown.hidden, .filter-dropdown.hidden { display: none; }
  .track-menu-item, .filter-item {
    padding: 5px 14px; font-size: 12px; cursor: default;
    color: var(--vscode-menu-foreground, var(--vscode-editor-foreground));
    white-space: nowrap;
  }
  .track-menu-item:hover, .filter-item:hover {
    background: var(--vscode-menu-selectionBackground, var(--vscode-list-hoverBackground));
    color: var(--vscode-menu-selectionForeground, inherit);
  }
  .track-menu-item.disabled { opacity: 0.35; pointer-events: none; }
  .track-menu-sep, .filter-sep {
    height: 1px; margin: 4px 0;
    background: var(--vscode-menu-separatorBackground, var(--vscode-panel-border));
  }
  /* チェックマーク用の固定幅スペース */
  .fcheck { display: inline-block; width: 1em; text-align: center; }

  /* ── 右ペイン ── */
  #right-pane { flex: 1; overflow: auto; user-select: none; }

  table {
    border-collapse: collapse; width: auto;
    table-layout: fixed;
    font-family: var(--vscode-editor-font-family, monospace);
    font-size: var(--vscode-editor-font-size, 13px);
  }
  thead {
    position: sticky; top: 0; z-index: 1;
    background: var(--vscode-editor-background);
  }
  th {
    text-align: left; padding: 3px 10px;
    border-bottom: 1px solid var(--vscode-panel-border);
    font-weight: normal; color: var(--vscode-descriptionForeground);
    white-space: nowrap; position: relative;
  }
  td {
    padding: 1px 10px;
    border-bottom: 1px solid
      var(--vscode-editor-lineHighlightBorder, var(--vscode-panel-border));
    white-space: nowrap;
  }
  /* 🔍 検索ボタン */
  #find-btn {
    position: absolute; right: 6px; top: 50%; transform: translateY(-50%);
    cursor: pointer; opacity: 0.5; font-size: 11px; user-select: none;
  }
  #find-btn:hover { opacity: 1; }
  /* 列幅: M B T Gate Ch Kind Data Value */
  thead th:nth-child(1) { width: calc(4ch + 20px); }
  thead th:nth-child(2) { width: calc(2ch + 20px); }
  thead th:nth-child(3) { width: calc(4ch + 20px); }
  thead th:nth-child(4) { width: calc(9ch + 20px); }
  thead th:nth-child(5) { width: calc(3ch + 20px); }
  thead th:nth-child(6) { width: calc(9ch + 20px); }
  thead th:nth-child(7) { width: calc(22ch + 20px); }
  thead th:nth-child(8) { width: calc(5ch + 20px); }
  /* 数値列（M B T Gate Ch）を右揃え */
  th:nth-child(1), td:nth-child(1),
  th:nth-child(2), td:nth-child(2),
  th:nth-child(3), td:nth-child(3),
  th:nth-child(4), td:nth-child(4),
  th:nth-child(5), td:nth-child(5) { text-align: right; }
  tr:hover td { background: var(--vscode-list-hoverBackground); }

  .row-note        { color: var(--vscode-editor-foreground); }
  .row-passthrough { color: var(--vscode-descriptionForeground); }

  /* ── 選択行（複数行選択） ── */
  tr.row-selected > td {
    background: var(--vscode-list-inactiveSelectionBackground);
  }

  /* ── カーソル行（ナビゲーションモード、row-selected より後で上書き） ── */
  tr.row-cursor > td {
    background: var(--vscode-list-activeSelectionBackground);
    color:      var(--vscode-list-activeSelectionForeground);
  }

  /* ── 編集可能セル ── */
  td.editable { cursor: text; }
  td.editable:hover {
    outline: 1px solid var(--vscode-focusBorder);
    outline-offset: -1px;
  }

  /* ── 編集中セル（編集モード） ── */
  td[contenteditable="true"] {
    outline: 2px solid var(--vscode-focusBorder);
    outline-offset: -2px;
    background: var(--vscode-input-background, var(--vscode-editor-background));
    color:      var(--vscode-input-foreground, var(--vscode-editor-foreground));
    user-select: text;
  }
</style>
</head>
<body>
<div id="container">
  <div id="left-pane">
    <div id="meta-info">読み込み中…</div>
    <div id="track-list"></div>
  </div>
  <div id="right-pane">
    <table>
      <thead>
        <tr>
          <th>M</th><th>B</th><th>T</th><th>Gate</th><th>Ch</th>
          <th>Kind<span id="find-btn" title="検索">🔍</span></th><th>Data</th><th>Value</th>
        </tr>
      </thead>
      <tbody id="event-tbody"></tbody>
    </table>
  </div>
</div>

<div id="track-dropdown" class="track-dropdown hidden">
  <div class="track-menu-item" data-action="add">トラック追加</div>
  <div class="track-menu-item" data-action="move-up">上へ移動</div>
  <div class="track-menu-item" data-action="move-down">下へ移動</div>
  <div class="track-menu-sep"></div>
  <div class="track-menu-item" data-action="delete">トラック削除</div>
</div>

<div id="filter-dropdown" class="filter-dropdown hidden">
  <div class="filter-item" data-filter="all">All</div>
  <div class="filter-item" data-filter="none">None</div>
  <div class="filter-sep"></div>
  <div class="filter-item" data-filter="note"><span class="fcheck">✓</span> Note</div>
  <div class="filter-item" data-filter="keyAftertouch"><span class="fcheck">✓</span> Key Aftertouch</div>
  <div class="filter-item" data-filter="controller"><span class="fcheck">✓</span> Controller</div>
  <div class="filter-item" data-filter="programChange"><span class="fcheck">✓</span> Program Change</div>
  <div class="filter-item" data-filter="channelAftertouch"><span class="fcheck">✓</span> Channel Aftertouch</div>
  <div class="filter-item" data-filter="pitchWheel"><span class="fcheck">✓</span> Pitch Wheel</div>
  <div class="filter-sep"></div>
  <div class="filter-item" data-filter="rpn"><span class="fcheck">✓</span> RPN (CC 100/101)</div>
  <div class="filter-item" data-filter="nrpn"><span class="fcheck">✓</span> NRPN (CC 98/99)</div>
</div>

<script>
(function() {
  const vscode = acquireVsCodeApi();

  // ── 状態 ────────────────────────────────────────────────────
  let allTracks  = [];
  let currentIdx = 0;      // 表示中トラックインデックス
  let cursorRow  = 0;      // カーソル行（選択範囲の末端）
  let anchorRow  = 0;      // 選択範囲の起点（Shift 操作で固定）
  let isEditing  = false;  // 編集モード中かどうか
  let editCell   = null;   // 現在編集中の <td>
  let editOrig   = '';     // 編集前の値
  let measureSegs = [];    // buildMeasureSegs の結果
  let ppq = 480;           // ticks per quarter note
  let isDragging = false;  // マウスドラッグ選択中かどうか

  // ── イベント種別フィルタ ──────────────────────────────────────
  const FILTER_CATS = ['note','keyAftertouch','controller','programChange',
                       'channelAftertouch','pitchWheel','rpn','nrpn'];
  const filterState = Object.fromEntries(FILTER_CATS.map(k => [k, true]));

  function getEventCategory(e) {
    if (e.kind === 'note') { return 'note'; }
    const r = e.raw;
    switch (r.type) {
      case 'noteAftertouch':    return 'keyAftertouch';
      case 'programChange':     return 'programChange';
      case 'channelAftertouch': return 'channelAftertouch';
      case 'pitchBend':         return 'pitchWheel';
      case 'controller': {
        const ct = r.controllerType;
        if (ct === 100 || ct === 101) { return 'rpn'; }
        if (ct === 98  || ct === 99)  { return 'nrpn'; }
        return 'controller';
      }
    }
    return null; // メタ・SysEx 等は常に表示
  }

  vscode.postMessage({ type: 'ready' });

  window.addEventListener('message', event => {
    const msg = event.data;
    if (msg.type === 'init') {
      init(msg);
    } else if (msg.type === 'error') {
      showParseError(msg.message);
    } else if (msg.type === 'update') {
      allTracks = msg.tracks;
      buildMeasureSegs(allTracks, ppq);
      if (msg.selectTrack !== undefined) {
        // トラック追加・移動・削除時: トラックリストを再描画して表示先を切り替える
        currentIdx = Math.max(0, Math.min(allTracks.length - 1, msg.selectTrack));
        cursorRow = 0; anchorRow = 0;
        renderTrackList();
      } else if (msg.cursorRow !== undefined) {
        cursorRow = msg.cursorRow;
        anchorRow = msg.cursorRow;
      }
      renderTable(allTracks[currentIdx] || []);
      restoreSelection();
    }
  });

  // ── 初期化 ──────────────────────────────────────────────────
  function init(msg) {
    allTracks = msg.tracks;
    ppq = msg.ppq;
    buildMeasureSegs(allTracks, ppq);
    document.getElementById('meta-info').innerHTML =
      'Format: ' + msg.format + '<br>PPQ: ' + msg.ppq;
    renderTrackList();
    selectTrack(0);
  }

  // ── 左ペイン ────────────────────────────────────────────────

  // トラック内の最初のチャンネルイベントからチャンネル番号（0-indexed）を返す
  // チャンネルイベントが存在しない場合は null
  function getTrackChannel(track) {
    for (const e of track) {
      if (e.kind === 'note') { return e.channel; }
      if (e.kind === 'passthrough' && e.raw.channel !== undefined) { return e.raw.channel; }
    }
    return null;
  }

  function renderTrackList() {
    // チャンネルありトラック数からゼロパディング桁数を決定（最低2桁）
    const midiCount = allTracks.filter(t => getTrackChannel(t) !== null).length;
    const midiDigits = Math.max(2, String(midiCount).length);
    let mIdx = 0;  // マスタートラック連番（1-indexed、ゼロパディングなし）
    let tIdx = 0;  // チャンネルトラック連番（1-indexed）
    document.getElementById('track-list').innerHTML = allTracks.map((track, i) => {
      const ch = getTrackChannel(track);
      let label;
      if (ch === null) {
        label = 'Track M' + (++mIdx);
      } else {
        const num = String(++tIdx).padStart(midiDigits, '0');
        label = 'Track ' + num + ' [ch' + String(ch + 1).padStart(2, '0') + ']';
      }
      return '<div class="track-item' + (i === currentIdx ? ' active' : '') +
        '" data-idx="' + i + '">' +
        '<span class="track-label">' + label + '</span>' +
        '<span class="track-menu-btn" data-idx="' + i + '">⋯</span>' +
        '</div>';
    }).join('');
  }

  // 左ペインのクリックリスナー（一度だけ登録）
  document.getElementById('track-list').addEventListener('click', function(e) {
    const btn = e.target.closest('.track-menu-btn');
    if (btn) {
      e.stopPropagation();
      openTrackMenu(Number(btn.dataset.idx), btn);
      return;
    }
    const item = e.target.closest('.track-item');
    if (item) { selectTrack(Number(item.dataset.idx)); }
  });

  // ── トラックドロップダウン ────────────────────────────────────
  const dropdown    = document.getElementById('track-dropdown');
  let menuTargetIdx = -1;

  function openTrackMenu(idx, btnEl) {
    // すでに同じ行のメニューが開いていればトグルで閉じる
    if (!dropdown.classList.contains('hidden') && menuTargetIdx === idx) {
      closeTrackMenu();
      return;
    }
    menuTargetIdx = idx;
    const rect = btnEl.getBoundingClientRect();
    // 左ペインの左端に揃え、ボタンの直下に表示
    dropdown.style.left = '4px';
    dropdown.style.top  = (rect.bottom + 2) + 'px';

    // 各項目の有効/無効を更新
    const isMaster = getTrackChannel(allTracks[idx]) === null;
    dropdown.querySelector('[data-action="delete"]').classList.toggle('disabled', isMaster);
    dropdown.querySelector('[data-action="move-up"]').classList.toggle('disabled', idx === 0);
    dropdown.querySelector('[data-action="move-down"]').classList.toggle('disabled', idx === allTracks.length - 1);

    dropdown.classList.remove('hidden');
  }

  function closeTrackMenu() {
    dropdown.classList.add('hidden');
    menuTargetIdx = -1;
  }

  // メニュー項目クリック
  dropdown.addEventListener('click', function(e) {
    const item = e.target.closest('.track-menu-item');
    if (!item) { return; }
    const action = item.dataset.action;
    const idx = menuTargetIdx;  // closeTrackMenu でリセットされる前に保存
    closeTrackMenu();
    switch (action) {
      case 'add':
        vscode.postMessage({ type: 'addTrack', trackIdx: idx });
        break;
      case 'move-up':
        vscode.postMessage({ type: 'moveTrack', trackIdx: idx, direction: 'up' });
        break;
      case 'move-down':
        vscode.postMessage({ type: 'moveTrack', trackIdx: idx, direction: 'down' });
        break;
      case 'delete':
        vscode.postMessage({ type: 'deleteTrack', trackIdx: idx });
        break;
    }
  });

  // メニュー外クリックで閉じる
  document.addEventListener('click', function(e) {
    if (!dropdown.classList.contains('hidden')) {
      if (!e.target.closest('#track-dropdown') && !e.target.closest('.track-menu-btn')) {
        closeTrackMenu();
      }
    }
    if (!filterDropdown.classList.contains('hidden')) {
      if (!e.target.closest('#filter-dropdown') && !e.target.closest('#find-btn')) {
        closeFilterMenu();
      }
    }
  });

  // ── フィルタドロップダウン ────────────────────────────────────
  const filterDropdown = document.getElementById('filter-dropdown');

  function openFilterMenu() {
    const btn = document.getElementById('find-btn');
    const rect = btn.getBoundingClientRect();
    filterDropdown.style.left = rect.left + 'px';
    filterDropdown.style.top  = (rect.bottom + 4) + 'px';
    filterDropdown.classList.remove('hidden');
  }

  function closeFilterMenu() {
    filterDropdown.classList.add('hidden');
  }

  document.getElementById('find-btn').addEventListener('click', function(e) {
    e.stopPropagation();
    filterDropdown.classList.contains('hidden') ? openFilterMenu() : closeFilterMenu();
  });

  filterDropdown.addEventListener('click', function(e) {
    const item = e.target.closest('.filter-item');
    if (!item) { return; }
    const f = item.dataset.filter;
    if (f === 'all') {
      FILTER_CATS.forEach(k => { filterState[k] = true; });
    } else if (f === 'none') {
      FILTER_CATS.forEach(k => { filterState[k] = false; });
    } else if (f in filterState) {
      filterState[f] = !filterState[f];
    } else { return; }
    // チェックマーク更新
    FILTER_CATS.forEach(k => {
      const chk = filterDropdown.querySelector('[data-filter="' + k + '"] .fcheck');
      if (chk) { chk.textContent = filterState[k] ? '✓' : ''; }
    });
    // フィルタ変更時はカーソルをリセットして再描画
    cursorRow = 0; anchorRow = 0;
    renderTable(allTracks[currentIdx] || []);
    restoreSelection();
  });

  function selectTrack(idx) {
    if (isEditing) { cancelEdit(); }
    currentIdx = idx;
    cursorRow  = 0;
    anchorRow  = 0;
    document.querySelectorAll('.track-item').forEach(el => {
      el.classList.toggle('active', Number(el.dataset.idx) === idx);
    });
    renderTable(allTracks[idx] || []);
    restoreSelection();
  }

  // ── テーブル描画 ─────────────────────────────────────────────
  function ed(content, trackIdx, eventIdx, field) {
    // contenteditable は編集開始時のみ付与するので、ここでは付けない
    return '<td class="editable"' +
      ' data-track="' + trackIdx + '"' +
      ' data-event="' + eventIdx + '"' +
      ' data-field="' + field    + '">' +
      content + '</td>';
  }

  // Gate 列専用: data-raw に生 tick 値を持ち、表示は gateToStr で変換する
  function edGate(gate, trackIdx, eventIdx) {
    return '<td class="editable"' +
      ' data-track="' + trackIdx + '"' +
      ' data-event="' + eventIdx + '"' +
      ' data-field="gate"' +
      ' data-raw="' + gate + '">' +
      gateToStr(gate) + '</td>';
  }

  // 表示値と編集値が異なる passthrough セル用（CC の controllerType 等）
  // data-raw に編集用の生数値を持ち、セルには getData() のフォーマット済み文字列を表示する
  function edRaw(display, rawVal, trackIdx, eventIdx, field) {
    return '<td class="editable"' +
      ' data-track="' + trackIdx + '"' +
      ' data-event="' + eventIdx + '"' +
      ' data-field="' + field    + '"' +
      ' data-raw="'   + rawVal   + '">' +
      display + '</td>';
  }

  // passthrough イベント種別ごとの Data/Value セル生成
  function ptDataCell(r, ti, ei) {
    switch (r.type) {
      case 'controller':     return edRaw(getData(r), r.controllerType, ti, ei, 'controllerType');
      case 'programChange':  return ed(r.programNumber, ti, ei, 'programNumber');
      case 'noteAftertouch': return ed(r.noteNumber,    ti, ei, 'noteAftNote');
      default:               return '<td>' + getData(r) + '</td>';
    }
  }
  function ptValueCell(r, ti, ei) {
    switch (r.type) {
      case 'controller':        return ed(r.value,  ti, ei, 'controllerValue');
      case 'pitchBend':         return ed(r.value,  ti, ei, 'pitchBendValue');
      case 'channelAftertouch': return ed(r.value,  ti, ei, 'aftertouchValue');
      case 'noteAftertouch':    return ed(r.amount, ti, ei, 'noteAftAmount');
      default:                  return '<td>' + getValue(r) + '</td>';
    }
  }

  // ノートナンバー → XGWorks 準拠表示（C3=60、例: "G# 1 [ 44]"）
  const NOTE_NAMES = ['C','C#','D','D#','E','F','F#','G','G#','A','A#','B'];
  function noteToStr(n) {
    const name   = NOTE_NAMES[n % 12].padEnd(2, ' ');
    const octave = Math.floor(n / 12) - 1;
    return name + octave + ' [' + String(n).padStart(3, ' ') + ']';
  }

  function renderTable(events) {
    const ti = currentIdx;
    document.getElementById('event-tbody').innerHTML = events.map((e, ei) => {
      // フィルタ判定: カテゴリがあり非表示なら行ごとスキップ
      const cat = getEventCategory(e);
      if (cat !== null && !filterState[cat]) { return ''; }
      if (e.kind === 'passthrough' && e.raw.type === 'endOfTrack') { return ''; }

      const mbt = tickToMBTObj(e.absoluteTick);
      if (e.kind === 'note') {
        return '<tr class="row-note" data-event-idx="' + ei + '">' +
          '<td>' + mbt.m + '</td>'                                                        +
          '<td>' + mbt.b + '</td>'                                                        +
          '<td>' + mbt.t + '</td>'                                                        +
          edGate(e.gate,    ti, ei)                                                       +
          ed(String(e.channel + 1).padStart(2, '0'), ti, ei, 'channel')                 +
          '<td>Note</td>'                                                                 +
          edRaw(noteToStr(e.noteNumber), e.noteNumber, ti, ei, 'noteNumber')              +
          ed(e.velocity,    ti, ei, 'velocity')                                          +
          '</tr>';
      } else {
        const r = e.raw;
        return '<tr class="row-passthrough" data-event-idx="' + ei + '">' +
          '<td>' + mbt.m + '</td>'                                                        +
          '<td>' + mbt.b + '</td>'                                                        +
          '<td>' + mbt.t + '</td>'                                                        +
          '<td>—</td>'                                                                    +
          '<td>' + (r.channel !== undefined ? String(r.channel + 1).padStart(2, '0') : '—') + '</td>' +
          '<td>' + getKindLabel(r)      + '</td>' +
          ptDataCell(r, ti, ei)                +
          ptValueCell(r, ti, ei)               +
          '</tr>';
      }
    }).join('');
  }

  // ── 選択範囲描画・スクロール ──────────────────────────────────
  function restoreSelection() {
    const rows = [...document.querySelectorAll('#event-tbody tr')];
    if (rows.length === 0) { return; }
    cursorRow = Math.max(0, Math.min(rows.length - 1, cursorRow));
    anchorRow = Math.max(0, Math.min(rows.length - 1, anchorRow));
    const lo = Math.min(anchorRow, cursorRow);
    const hi = Math.max(anchorRow, cursorRow);
    rows.forEach((row, i) => {
      row.classList.toggle('row-selected', i >= lo && i <= hi);
      row.classList.toggle('row-cursor',   i === cursorRow);
    });
    rows[cursorRow].scrollIntoView({ block: 'nearest' });
  }

  // ── 編集モード ───────────────────────────────────────────────
  function enterEdit(cell, startChar) {
    if (isEditing) { confirmEdit(); }
    // 編集開始で選択を cursorRow に折り畳む
    anchorRow = cursorRow;
    editCell  = cell;
    // data-raw がある列（Gate）は生 tick 値を editOrig として保持する
    const rawVal = cell.dataset.raw !== undefined ? cell.dataset.raw : cell.textContent.trim();
    editOrig  = rawVal;
    cell.setAttribute('contenteditable', 'true');

    if (startChar !== undefined) {
      // 数字キーで開始: その文字で上書きしてカーソルを末尾に
      cell.textContent = startChar;
      cell.focus();
      const sel = window.getSelection();
      const range = document.createRange();
      range.selectNodeContents(cell);
      range.collapse(false);
      sel.removeAllRanges();
      sel.addRange(range);
    } else {
      // Enter/F2/ダブルクリックで開始: raw 値を表示して全選択
      cell.textContent = rawVal;
      cell.focus();
      const sel = window.getSelection();
      const range = document.createRange();
      range.selectNodeContents(cell);
      sel.removeAllRanges();
      sel.addRange(range);
    }
    isEditing = true;
  }

  function confirmEdit() {
    if (!isEditing || !editCell) { return; }
    const cell   = editCell;
    const newVal = cell.textContent.trim();
    const orig   = editOrig;
    cell.removeAttribute('contenteditable');
    isEditing = false;
    editCell  = null;
    editOrig  = '';
    if (newVal !== orig) {
      vscode.postMessage({
        type:     'edit',
        trackIdx: Number(cell.dataset.track),
        eventIdx: Number(cell.dataset.event),
        field:    cell.dataset.field,
        value:    newVal,
      });
      // update メッセージで再描画されるので表示は newVal のままでよい
    } else {
      // 変更なし: data-raw があると表示と生値が異なる場合があるので再描画で確実に戻す
      renderTable(allTracks[currentIdx] || []);
      restoreSelection();
    }
  }

  function cancelEdit() {
    if (!isEditing || !editCell) { return; }
    editCell.removeAttribute('contenteditable');
    isEditing = false;
    editCell  = null;
    editOrig  = '';
    // 再描画で確実に元の表示に戻す（data-raw セルのフォーマット表示を含む）
    renderTable(allTracks[currentIdx] || []);
    restoreSelection();
  }

  // ── キーボード ────────────────────────────────────────────────
  document.addEventListener('keydown', function(e) {
    if (isEditing) {
      if (e.key === 'Escape') {
        e.preventDefault();
        cancelEdit();
      } else if (e.key === 'Enter') {
        e.preventDefault();
        confirmEdit();
      } else if (e.key === 'Tab') {
        e.preventDefault();
        const cells = [...editCell.closest('tr').querySelectorAll('td.editable')];
        const idx   = cells.indexOf(editCell);
        confirmEdit();
        const next = e.shiftKey ? cells[idx - 1] : cells[idx + 1];
        if (next) { enterEdit(next); }
      }
    } else {
      // ── ナビゲーションモード ──────────────────────────────────
      const rows = [...document.querySelectorAll('#event-tbody tr')];
      if (rows.length === 0) { return; }

      if (e.key === 'ArrowDown') {
        e.preventDefault();
        cursorRow = Math.min(rows.length - 1, cursorRow + 1);
        if (!e.shiftKey) { anchorRow = cursorRow; }
        restoreSelection();
      } else if (e.key === 'ArrowUp') {
        e.preventDefault();
        cursorRow = Math.max(0, cursorRow - 1);
        if (!e.shiftKey) { anchorRow = cursorRow; }
        restoreSelection();
      } else if (e.key === 'Enter' || e.key === 'F2') {
        e.preventDefault();
        if (anchorRow !== cursorRow) { return; } // 複数行選択中は編集モードに入らない
        const cell = rows[cursorRow]?.querySelector('td.editable');
        if (cell) { enterEdit(cell); }
      } else if (/^[0-9]$/.test(e.key)) {
        if (anchorRow !== cursorRow) { return; }
        const cell = rows[cursorRow]?.querySelector('td.editable');
        if (cell) { e.preventDefault(); enterEdit(cell, e.key); }
      } else if (e.key === 'Delete') {
        e.preventDefault();
        const visRows = [...document.querySelectorAll('#event-tbody tr')];
        const lo = Math.min(anchorRow, cursorRow);
        const hi = Math.max(anchorRow, cursorRow);
        const loIdx = Number(visRows[lo]?.dataset.eventIdx ?? lo);
        const hiIdx = Number(visRows[hi]?.dataset.eventIdx ?? hi);
        vscode.postMessage({ type: 'deleteRows', trackIdx: currentIdx, lo: loIdx, hi: hiIdx });
      } else if ((e.ctrlKey || e.metaKey) && e.key === 'c') {
        e.preventDefault();
        const visRows = [...document.querySelectorAll('#event-tbody tr')];
        const lo = Math.min(anchorRow, cursorRow);
        const hi = Math.max(anchorRow, cursorRow);
        const loIdx = Number(visRows[lo]?.dataset.eventIdx ?? lo);
        const hiIdx = Number(visRows[hi]?.dataset.eventIdx ?? hi);
        vscode.postMessage({ type: 'copy', trackIdx: currentIdx, lo: loIdx, hi: hiIdx });
      } else if ((e.ctrlKey || e.metaKey) && e.key === 'v') {
        e.preventDefault();
        vscode.postMessage({
          type:          'paste',
          trackIdx:      currentIdx,
          afterEventIdx: Math.max(anchorRow, cursorRow),
        });
      }
    }
  });

  // ── マウス ────────────────────────────────────────────────────
  const tbody = document.getElementById('event-tbody');

  // mousedown: 行選択の起点（click の代わりに使うことでドラッグ選択と統合）
  tbody.addEventListener('mousedown', function(e) {
    const row = e.target.closest('tr');
    if (!row) { return; }
    // 編集中セル内のクリックはテキストカーソル移動として許可
    if (isEditing && editCell && editCell.contains(e.target)) { return; }
    if (isEditing) { confirmEdit(); }
    const rows = [...document.querySelectorAll('#event-tbody tr')];
    const rowIdx = rows.indexOf(row);
    if (rowIdx < 0) { return; }
    cursorRow = rowIdx;
    if (!e.shiftKey) { anchorRow = cursorRow; }
    isDragging = true;
    restoreSelection();
  });

  // mouseover: ドラッグ中に行をまたいだら cursorRow を更新
  tbody.addEventListener('mouseover', function(e) {
    if (!isDragging) { return; }
    const row = e.target.closest('tr');
    if (!row) { return; }
    const rows = [...document.querySelectorAll('#event-tbody tr')];
    const rowIdx = rows.indexOf(row);
    if (rowIdx < 0 || rowIdx === cursorRow) { return; }
    cursorRow = rowIdx;
    restoreSelection();
  });

  // mouseup: ドラッグ終了
  document.addEventListener('mouseup', function() {
    isDragging = false;
  });

  tbody.addEventListener('dblclick', function(e) {
    const cell = e.target.closest('td.editable');
    if (!cell) { return; }
    // mousedown で anchorRow/cursorRow は設定済み。編集モードに入るだけ
    enterEdit(cell);
  });

  // ── エラー表示 ───────────────────────────────────────────────
  function showParseError(message) {
    document.getElementById('meta-info').textContent = '読み込みエラー';
    document.getElementById('track-list').innerHTML  = '';
    document.getElementById('event-tbody').innerHTML =
      '<tr><td colspan="8" style="padding:28px 20px;border:none;">' +
        '<div style="color:var(--vscode-errorForeground,#f48771);' +
          'font-weight:bold;margin-bottom:10px;font-size:13px;">' +
          '⚠ ファイルを解析できませんでした</div>' +
        '<div style="color:var(--vscode-descriptionForeground);font-size:11px;' +
          'font-family:var(--vscode-editor-font-family,monospace);' +
          'white-space:pre-wrap;word-break:break-all;">' +
          escHtml(message) +
        '</div>' +
      '</td></tr>';
  }

  // ── M:B:T / Gate 変換 ────────────────────────────────────────
  function buildMeasureSegs(tracks, ppqVal) {
    ppq = ppqVal;
    const sigs = new Map();
    for (const track of tracks) {
      for (const ev of track) {
        if (ev.kind === 'passthrough' && ev.raw.type === 'timeSignature') {
          sigs.set(ev.absoluteTick, { num: ev.raw.numerator, den: ev.raw.denominator });
        }
      }
    }
    if (!sigs.has(0)) { sigs.set(0, { num: 4, den: 4 }); }
    const sorted = [...sigs.entries()].sort((a, b) => a[0] - b[0]);
    measureSegs = [];
    let measure = 1;
    for (let i = 0; i < sorted.length; i++) {
      const [tick, { num, den }] = sorted[i];
      const tpb = ppqVal * (4 / den);
      const tpm = tpb * num;
      measureSegs.push({ startTick: tick, startMeasure: measure, tpb, tpm });
      if (i + 1 < sorted.length) {
        const nextTick = sorted[i + 1][0];
        measure += Math.ceil((nextTick - tick) / tpm);
      }
    }
  }

  function tickToMBTObj(tick) {
    if (measureSegs.length === 0) { return { m: 1, b: 1, t: tick }; }
    let seg = measureSegs[0];
    for (let i = measureSegs.length - 1; i >= 0; i--) {
      if (measureSegs[i].startTick <= tick) { seg = measureSegs[i]; break; }
    }
    const fromSeg = tick - seg.startTick;
    const m = Math.floor(fromSeg / seg.tpm);
    const inMeasure = fromSeg - m * seg.tpm;
    const b = Math.floor(inMeasure / seg.tpb);
    const t = Math.round(inMeasure - b * seg.tpb);
    return { m: seg.startMeasure + m, b: b + 1, t };
  }

  function gateToStr(gate) {
    if (gate === 0) { return '0'; }
    const beats = Math.floor(gate / ppq);
    const ticks = gate % ppq;
    if (beats === 0) { return String(ticks); }
    return beats + ':' + ticks;
  }

  // ── ヘルパー ─────────────────────────────────────────────────
  function getKindLabel(r) {
    const map = {
      noteOff: 'NoteOff', controller: 'Control', programChange: 'PrgChg',
      channelAftertouch: 'ChAT', noteAftertouch: 'NoteAT', pitchBend: 'Bend',
      setTempo: 'Tempo', timeSignature: 'TimeSig', keySignature: 'KeySig',
      trackName: 'TrackName', instrumentName: 'InstName',
      text: 'Text', lyrics: 'Lyrics', marker: 'Marker', cuePoint: 'CuePoint',
      copyrightNotice: 'Copyright', sequencerSpecific: 'SeqSpec',
      sysEx: 'SysEx', endSysEx: 'EndSysEx', endOfTrack: 'EndOfTrack',
    };
    return map[r.type] || r.type;
  }

  // CC コントローラー番号 → 名称テーブル（後から追記してください）
  const CC_NAMES = {
    0: 'Bank Select MSB',
    1: 'Modulation',
    2: 'Breath Controller',
    4: 'Foot Controller',
    5: 'Portamento Time',
    6: 'Data Entry MSB',
    7: 'Volume',
    8: 'Balance',
    10: 'Pan',
    11: 'Expression',
    16: 'General Purpose Cntrl 1',
    17: 'General Purpose Cntrl 2',
    18: 'General Purpose Cntrl 3',
    19: 'General Purpose Cntrl 4',
    32: 'Bank Select LSB',
    38: 'Data Entry LSB',
    64: 'Hold1',
    65: 'Portamento',
    66: 'Sostenuto',
    67: 'Soft Pedal',
    69: 'Hold2',
    71: 'Harmonic Content',
    72: 'Release Time',
    73: 'Attack Time',
    74: 'Brightness',
    75: 'Decay Time',
    76: 'Vibrato Rate',
    77: 'Vibrato Depth',
    78: 'Vibrato Delay',
    80: 'General Purpose Cntrl 5',
    81: 'General Purpose Cntrl 6',
    82: 'General Purpose Cntrl 7',
    83: 'General Purpose Cntrl 8',
    84: 'Portamento Control',
    91: 'Reverb Send',
    93: 'Chorus Send',
    94: 'Variation Send',
    96: 'RPN Increment',
    97: 'RPN Decrement',
    98: 'NRPN LSB',
    99: 'NRPN MSB',
    100: 'RPN LSB',
    101: 'RPN MSB',
    120: 'All Sound Off',
    121: 'Reset All Controllers',
    122: 'Local Control',
    123: 'All Notes Off',
    124: 'Omni Mode Off',
    125: 'Omni Mode On',
    126: 'Mono',
    127: 'Poly',
  };

  // ── SysEx パターン識別 ───────────────────────────────────────
  // null はワイルドカード（デバイス ID など可変バイトに使用）
  const SYSEX_LABELS = [
    { label: 'GM On',    pattern: [0x7E, 0x7F, 0x09, 0x01] },
    { label: 'GM2 On',   pattern: [0x7E, 0x7F, 0x09, 0x03] },
    { label: 'GS Reset', pattern: [0x41, null, 0x42, 0x12, 0x40, 0x00, 0x7F, 0x00, 0x41] },
    { label: 'XG Reset', pattern: [0x43, null, 0x4C, 0x00, 0x00, 0x7E, 0x00] },
  ];

  function getSysExLabel(data) {
    // midi-file は F7 を data 末尾に含む場合があるため除いて比較する
    const bytes = (data.length > 0 && data[data.length - 1] === 0xF7)
      ? Array.from(data).slice(0, -1) : Array.from(data);
    for (const { label, pattern } of SYSEX_LABELS) {
      if (bytes.length === pattern.length &&
          pattern.every((b, i) => b === null || bytes[i] === b)) {
        return label;
      }
    }
    return null;
  }

  // hex バイト列を最大 MAX バイトまで表示し、超過分は … に置換
  function hexTrunc(data, max) {
    const bytes = Array.from(data);
    const hex = bytes.slice(0, max).map(b => b.toString(16).padStart(2, '0')).join(' ');
    return bytes.length > max ? hex + ' …' : hex;
  }

  function getData(r) {
    if (r.noteNumber     !== undefined) return r.noteNumber;
    if (r.controllerType !== undefined) {
      const name = CC_NAMES[r.controllerType];
      return name ? name + ' [' + r.controllerType + ']' : r.controllerType;
    }
    if (r.programNumber  !== undefined) return r.programNumber;
    if (r.microsecondsPerBeat !== undefined) return Math.round(60000000 / r.microsecondsPerBeat) + ' BPM';
    if (r.numerator           !== undefined) return r.numerator + '/' + r.denominator;
    if (r.text                !== undefined) return escHtml(r.text);
    if (r.data !== undefined) {
      // SysEx: 既知パターンなら名称、不明なら hex（最大5バイト + …）
      if (r.type === 'sysEx') {
        const label = getSysExLabel(r.data);
        if (label) { return label; }
      }
      return hexTrunc(r.data, 5);
    }
    return '—';
  }

  function getValue(r) {
    if (r.velocity !== undefined) return r.velocity;
    if (r.value    !== undefined) return r.value;
    if (r.amount   !== undefined) return r.amount;
    return '—';
  }

  function escHtml(s) {
    return s.replace(/&/g,'&amp;').replace(/</g,'&lt;').replace(/>/g,'&gt;');
  }
})();
</script>
</body>
</html>`;
}

// ---------------------------------------------------------------------------
// activate / deactivate
// ---------------------------------------------------------------------------

export function activate(context: vscode.ExtensionContext): void {
  context.subscriptions.push(MidiEditorProvider.register(context));
  console.log('vscode-midi-smf: activated');
}

export function deactivate(): void {}
