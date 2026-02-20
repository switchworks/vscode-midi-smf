import type { MidiEvent, MidiNoteOnEvent, MidiNoteOffEvent, MidiData } from 'midi-file';

// ---------------------------------------------------------------------------
// EditorEvent 型定義
// ---------------------------------------------------------------------------

/**
 * NoteOn + NoteOff を統合した UI 表示用ノートイベント。
 *
 * absoluteTick: NoteOn の絶対 tick。editorToRaw がこれを使って正確な位置を再現する。
 * deltaTime:    UI 表示用の相対 tick（元の NoteOn の deltaTime をそのまま保持）。
 *
 * _offType について:
 *   'noteOff' ... 0x8n ステータスの通常 NoteOff
 *   'byte9'   ... 0x9n ステータスで書かれた NoteOff (NoteOn velocity=0)
 *                 parseMidi は NoteOn-v0 を { type:'noteOff', byte9:true } に変換する。
 *                 editorToRaw で byte9:true を付けて書き戻すことでバイト列を再現する。
 */
export type NoteEditorEvent = {
  kind: 'note';
  absoluteTick: number;  // NoteOn の絶対 tick（editorToRaw が使用）
  deltaTime: number;     // UI 表示用（元の NoteOn.deltaTime）
  channel: number;
  noteNumber: number;
  velocity: number;
  gate: number;          // ticks 単位のノート長（NoteOffTick - NoteOnTick）
  offVelocity: number;
  _offType: 'noteOff' | 'byte9';
  _onRunning: boolean;
  _offRunning: boolean;
};

/** Note 以外のイベントをそのまま通すラッパー */
export type PassthroughEditorEvent = {
  kind: 'passthrough';
  absoluteTick: number;  // このイベントの絶対 tick（editorToRaw が使用）
  raw: MidiEvent;
};

export type EditorEvent = NoteEditorEvent | PassthroughEditorEvent;

// ---------------------------------------------------------------------------
// convertToFormat1: Format 0 → Format 1 一方通行変換
// ---------------------------------------------------------------------------

/**
 * Format 0 の MidiData を Format 1 に一方通行変換する。
 * Format 0 以外（Format 1/2）はそのまま返す。
 *
 * 変換ルール:
 *   Track 0（テンポ専用）: メタイベント（endOfTrack 除く）・SysEx
 *   Track 1〜:            チャンネルイベントをチャンネル番号昇順で 1 トラックずつ
 *
 * 各トラック末尾に endOfTrack (deltaTime=0) を追加する。
 */
export function convertToFormat1(rawData: MidiData): MidiData {
  if (rawData.header.format !== 0 || rawData.tracks.length !== 1) {
    return rawData;
  }

  const sourceTrack = rawData.tracks[0];

  // 絶対 tick を付けてイベントを分類する
  let absTick = 0;
  const track0: { tick: number; event: MidiEvent }[] = [];
  const channelMap = new Map<number, { tick: number; event: MidiEvent }[]>();

  for (const ev of sourceTrack) {
    absTick += ev.deltaTime;

    // endOfTrack は各トラックの末尾に自動追加するのでスキップ
    if ((ev as any).meta === true && ev.type === 'endOfTrack') { continue; }

    // メタイベント & SysEx → Track 0
    if ((ev as any).meta === true || ev.type === 'sysEx' || ev.type === 'endSysEx') {
      track0.push({ tick: absTick, event: ev });
      continue;
    }

    // チャンネルイベント → チャンネル別バケツ
    const ch = (ev as any).channel as number;
    if (!channelMap.has(ch)) { channelMap.set(ch, []); }
    channelMap.get(ch)!.push({ tick: absTick, event: ev });
  }

  // absoluteTick 順にソートして deltaTime を再計算し、endOfTrack を末尾に付ける
  function buildTrack(entries: { tick: number; event: MidiEvent }[]): MidiEvent[] {
    entries.sort((a, b) => a.tick - b.tick);
    let prev = 0;
    const result: MidiEvent[] = entries.map(({ tick, event }) => {
      const delta = tick - prev;
      prev = tick;
      return { ...event, deltaTime: delta } as MidiEvent;
    });
    result.push({ deltaTime: 0, meta: true, type: 'endOfTrack' } as MidiEvent);
    return result;
  }

  const newTracks: MidiEvent[][] = [buildTrack(track0)];
  const sortedChannels = [...channelMap.keys()].sort((a, b) => a - b);
  for (const ch of sortedChannels) {
    newTracks.push(buildTrack(channelMap.get(ch)!));
  }

  return {
    header: { ...rawData.header, format: 1, numTracks: newTracks.length },
    tracks: newTracks,
  };
}

// ---------------------------------------------------------------------------
// rawToEditor: RawEvent列 → EditorEvent列
// ---------------------------------------------------------------------------

type PendingEntry = { eventIndex: number; absoluteTick: number };

/**
 * midi-file のパース結果（トラック配列）を EditorEvent 列に変換する。
 * - NoteOn/NoteOff をチャンネル・ノート番号でペアリングして NoteEditorEvent に統合する。
 * - 多音重複は FIFO で対処する。
 * - Note 以外のイベントは PassthroughEditorEvent としてそのまま保持する。
 */
export function rawToEditor(rawTracks: MidiEvent[][]): EditorEvent[][] {
  return rawTracks.map(track => {
    const pending = new Map<string, PendingEntry[]>();
    const result: EditorEvent[] = [];
    let absoluteTick = 0;

    for (const raw of track) {
      absoluteTick += raw.deltaTime;

      if (raw.type === 'noteOn' && (raw as MidiNoteOnEvent).velocity > 0) {
        const on = raw as MidiNoteOnEvent;
        const key = `${on.channel}-${on.noteNumber}`;
        if (!pending.has(key)) { pending.set(key, []); }
        const idx = result.length;
        result.push({
          kind: 'note',
          absoluteTick,
          deltaTime: on.deltaTime,
          channel: on.channel,
          noteNumber: on.noteNumber,
          velocity: on.velocity,
          gate: 0,
          offVelocity: 0,
          _offType: 'noteOff',
          _onRunning: on.running === true,
          _offRunning: false,
        });
        pending.get(key)!.push({ eventIndex: idx, absoluteTick });

      } else if (raw.type === 'noteOff') {
        // parseMidi は NoteOn-v0 を { type:'noteOff', byte9:true } に変換済み。
        // 上の noteOn 分岐と合わせてすべての NoteOff をここで処理できる。
        const off = raw as MidiNoteOffEvent;
        const key = `${off.channel}-${off.noteNumber}`;
        const queue = pending.get(key);
        if (queue && queue.length > 0) {
          const { eventIndex, absoluteTick: onTick } = queue.shift()!;
          const note = result[eventIndex] as NoteEditorEvent;
          note.gate        = absoluteTick - onTick;
          note.offVelocity = off.velocity;
          note._offType    = off.byte9 ? 'byte9' : 'noteOff';
          note._offRunning = off.running === true;
        } else {
          // 対応する NoteOn がない NoteOff は Passthrough として保持する
          result.push({ kind: 'passthrough', absoluteTick, raw });
        }

      } else {
        result.push({ kind: 'passthrough', absoluteTick, raw });
      }
    }

    // 未解決のまま残った NoteOn は gate=0 のまま結果に残る

    return result;
  });
}

// ---------------------------------------------------------------------------
// editorToRaw: EditorEvent列 → RawEvent列
// ---------------------------------------------------------------------------

/**
 * EditorEvent 列を midi-file の MidiEvent 列に戻す。
 * 各 EditorEvent が持つ absoluteTick を使って絶対 tick を直接計算し、
 * 絶対 tick 順にソートしてから deltaTime を再計算する。
 *
 * currentTick のような累積値は使わない。absoluteTick を信頼することで
 * 多音重複・running status でも正しい位置が保証される。
 */
export function editorToRaw(editorTracks: EditorEvent[][]): MidiEvent[][] {
  return editorTracks.map(track => {
    const abs: { tick: number; event: MidiEvent }[] = [];

    for (const e of track) {
      if (e.kind === 'passthrough') {
        // endOfTrack は後で正規化して付け直すためスキップ
        if ((e.raw as any).type === 'endOfTrack') { continue; }
        abs.push({ tick: e.absoluteTick, event: e.raw });
      } else {
        const onEvent: MidiNoteOnEvent = {
          deltaTime: 0,
          type: 'noteOn',
          channel: e.channel,
          noteNumber: e.noteNumber,
          velocity: e.velocity,
          ...(e._onRunning ? { running: true as const } : {}),
        };
        abs.push({ tick: e.absoluteTick, event: onEvent });

        const offEvent: MidiNoteOffEvent = {
          deltaTime: 0,
          type: 'noteOff',
          channel: e.channel,
          noteNumber: e.noteNumber,
          velocity: e.offVelocity,
          ...(e._offType === 'byte9' ? { byte9: true as const } : {}),
          ...(e._offRunning ? { running: true as const } : {}),
        };
        abs.push({ tick: e.absoluteTick + e.gate, event: offEvent });
      }
    }

    // 絶対 tick 順にソートして deltaTime を再計算する（安定ソートで挿入順を保持）
    abs.sort((a, b) => a.tick - b.tick);
    let prev = 0;
    const result = abs.map(({ tick, event }) => {
      const delta = tick - prev;
      prev = tick;
      return { ...event, deltaTime: delta } as MidiEvent;
    });

    // endOfTrack を末尾に正規化して付け直す（重複・欠落・位置ずれをすべて吸収する）
    result.push({ deltaTime: 0, meta: true, type: 'endOfTrack' } as MidiEvent);
    return result;
  });
}
