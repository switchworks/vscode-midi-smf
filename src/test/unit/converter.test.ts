import * as assert from 'assert';
import { parseMidi, writeMidi } from 'midi-file';
import { rawToEditor, editorToRaw, convertToFormat1, NoteEditorEvent, PassthroughEditorEvent } from '../../converter';

function toHex(bytes: number[]): string {
  return Buffer.from(bytes).toString('hex');
}

// ---------------------------------------------------------------------------
// convertToFormat1 のテスト
// ---------------------------------------------------------------------------

describe('convertToFormat1', () => {

  it('Format 1 はそのまま返す（同一参照）', () => {
    const midiData = parseMidi(Buffer.from(writeMidi({
      header: { format: 1, numTracks: 1, ticksPerBeat: 480 },
      tracks: [[{ deltaTime: 0, meta: true, type: 'endOfTrack' }]],
    })));
    const result = convertToFormat1(midiData);
    assert.strictEqual(result, midiData);
  });

  it('Format 0 → Format 1: header.format が 1 になり numTracks が更新される', () => {
    const raw = parseMidi(Buffer.from(writeMidi({
      header: { format: 0, numTracks: 1, ticksPerBeat: 480 },
      tracks: [[
        { deltaTime: 0,   type: 'noteOn',  channel: 0, noteNumber: 60, velocity: 100 },
        { deltaTime: 480, type: 'noteOff', channel: 0, noteNumber: 60, velocity: 0   },
        { deltaTime: 0,   meta: true, type: 'endOfTrack' },
      ]],
    })));
    const result = convertToFormat1(raw);
    assert.strictEqual(result.header.format,    1);
    assert.strictEqual(result.header.numTracks, result.tracks.length);
  });

  it('テンポ・拍子は Track 0 へ、ノートはチャンネルトラックへ', () => {
    const raw = parseMidi(Buffer.from(writeMidi({
      header: { format: 0, numTracks: 1, ticksPerBeat: 480 },
      tracks: [[
        { deltaTime: 0,   meta: true, type: 'setTempo', microsecondsPerBeat: 500000 },
        { deltaTime: 0,   type: 'noteOn',  channel: 0, noteNumber: 60, velocity: 100 },
        { deltaTime: 480, type: 'noteOff', channel: 0, noteNumber: 60, velocity: 0   },
        { deltaTime: 0,   meta: true, type: 'endOfTrack' },
      ]],
    })));
    const result = convertToFormat1(raw);

    assert.strictEqual(result.tracks.length, 2); // Track0 + ch0

    const t0types = result.tracks[0].map(e => e.type);
    assert.ok(t0types.includes('setTempo'),    'Track 0 に setTempo が含まれる');
    assert.ok(t0types.includes('endOfTrack'),  'Track 0 に endOfTrack が含まれる');
    assert.ok(!t0types.includes('noteOn'),     'Track 0 に noteOn が含まれない');

    const t1types = result.tracks[1].map(e => e.type);
    assert.ok(t1types.includes('noteOn'),      'Track 1 に noteOn が含まれる');
    assert.ok(t1types.includes('noteOff'),     'Track 1 に noteOff が含まれる');
    assert.ok(t1types.includes('endOfTrack'),  'Track 1 に endOfTrack が含まれる');
  });

  it('複数チャンネルのノートがチャンネル昇順で別トラックに分離される', () => {
    const raw = parseMidi(Buffer.from(writeMidi({
      header: { format: 0, numTracks: 1, ticksPerBeat: 480 },
      tracks: [[
        { deltaTime: 0,   type: 'noteOn',  channel: 1, noteNumber: 62, velocity: 90  },
        { deltaTime: 0,   type: 'noteOn',  channel: 0, noteNumber: 60, velocity: 100 },
        { deltaTime: 480, type: 'noteOff', channel: 1, noteNumber: 62, velocity: 0   },
        { deltaTime: 0,   type: 'noteOff', channel: 0, noteNumber: 60, velocity: 0   },
        { deltaTime: 0,   meta: true, type: 'endOfTrack' },
      ]],
    })));
    const result = convertToFormat1(raw);

    assert.strictEqual(result.tracks.length, 3); // Track0 + ch0 + ch1

    // ch0 が Track 1、ch1 が Track 2（チャンネル番号昇順）
    const t1ch = result.tracks[1]
      .filter(e => (e as any).channel !== undefined)
      .map(e => (e as any).channel);
    assert.ok(t1ch.every((c: number) => c === 0), 'Track 1 は ch0 のみ');

    const t2ch = result.tracks[2]
      .filter(e => (e as any).channel !== undefined)
      .map(e => (e as any).channel);
    assert.ok(t2ch.every((c: number) => c === 1), 'Track 2 は ch1 のみ');
  });

  it('SysEx は Track 0 に移動する', () => {
    const raw = parseMidi(Buffer.from(writeMidi({
      header: { format: 0, numTracks: 1, ticksPerBeat: 480 },
      tracks: [[
        { deltaTime: 0,   type: 'sysEx',  data: [0x7e, 0x7f, 0x09, 0x01] },
        { deltaTime: 0,   type: 'noteOn', channel: 0, noteNumber: 60, velocity: 100 },
        { deltaTime: 480, type: 'noteOff',channel: 0, noteNumber: 60, velocity: 0   },
        { deltaTime: 0,   meta: true, type: 'endOfTrack' },
      ]],
    })));
    const result = convertToFormat1(raw);

    const t0types = result.tracks[0].map(e => e.type);
    assert.ok(t0types.includes('sysEx'), 'Track 0 に sysEx が含まれる');

    const t1types = result.tracks[1].map(e => e.type);
    assert.ok(!t1types.includes('sysEx'), 'Track 1 に sysEx が含まれない');
  });

  it('変換後も rawToEditor → editorToRaw でノートが正しく往復する', () => {
    const raw = parseMidi(Buffer.from(writeMidi({
      header: { format: 0, numTracks: 1, ticksPerBeat: 480 },
      tracks: [[
        { deltaTime: 0,   meta: true, type: 'setTempo', microsecondsPerBeat: 500000 },
        { deltaTime: 0,   type: 'noteOn',  channel: 0, noteNumber: 60, velocity: 100 },
        { deltaTime: 480, type: 'noteOff', channel: 0, noteNumber: 60, velocity: 0   },
        { deltaTime: 0,   meta: true, type: 'endOfTrack' },
      ]],
    })));
    const converted = convertToFormat1(raw);
    const editorEvents = rawToEditor(converted.tracks);
    const restoredTracks = editorToRaw(editorEvents);

    // ch0 トラック（Track 1）にノートが存在する
    const noteEvents = editorEvents[1].filter(e => e.kind === 'note') as NoteEditorEvent[];
    assert.strictEqual(noteEvents.length, 1);
    assert.strictEqual(noteEvents[0].noteNumber, 60);
    assert.strictEqual(noteEvents[0].gate,       480);

    // Track 1 の往復確認（バイト列は変化するが型構造が保持される）
    const restoredNotes = restoredTracks[1].filter(e => e.type === 'noteOn');
    assert.strictEqual(restoredNotes.length, 1);
  });

});

// ---------------------------------------------------------------------------
// rawToEditor のテスト
// ---------------------------------------------------------------------------

describe('rawToEditor', () => {

  it('基本: NoteOn/NoteOff ペアを NoteEditorEvent に統合する', () => {
    const tracks = parseMidi(Buffer.from(writeMidi({
      header: { format: 0, numTracks: 1, ticksPerBeat: 480 },
      tracks: [[
        { deltaTime: 0,   type: 'noteOn',  channel: 0, noteNumber: 60, velocity: 100 },
        { deltaTime: 480, type: 'noteOff', channel: 0, noteNumber: 60, velocity: 0   },
        { deltaTime: 0,   meta: true, type: 'endOfTrack' },
      ]]
    }))).tracks;

    const result = rawToEditor(tracks);
    assert.strictEqual(result[0].length, 2); // Note + endOfTrack(passthrough)

    const note = result[0][0] as NoteEditorEvent;
    assert.strictEqual(note.kind,        'note');
    assert.strictEqual(note.channel,     0);
    assert.strictEqual(note.noteNumber,  60);
    assert.strictEqual(note.velocity,    100);
    assert.strictEqual(note.gate,        480);
    assert.strictEqual(note.offVelocity, 0);
    assert.strictEqual(note._offType,    'noteOff');
    assert.strictEqual(note._onRunning,  false);
    assert.strictEqual(note._offRunning, false);
  });

  it('byte9: NoteOn-v0 は _offType:"byte9" として記録される', () => {
    // writeMidi に { type:'noteOn', velocity:0 } を渡すと 0x9n+velocity=0 のバイト列になる。
    // parseMidi はそれを { type:'noteOff', byte9:true } として返す。
    const tracks = parseMidi(Buffer.from(writeMidi({
      header: { format: 0, numTracks: 1, ticksPerBeat: 480 },
      tracks: [[
        { deltaTime: 0,   type: 'noteOn', channel: 0, noteNumber: 60, velocity: 100 },
        { deltaTime: 480, type: 'noteOn', channel: 0, noteNumber: 60, velocity: 0   }, // NoteOn-v0
        { deltaTime: 0,   meta: true, type: 'endOfTrack' },
      ]]
    }))).tracks;

    const result = rawToEditor(tracks);
    const note = result[0][0] as NoteEditorEvent;
    assert.strictEqual(note.gate,     480);
    assert.strictEqual(note._offType, 'byte9');
  });

  it('running status: _onRunning / _offRunning が正しく記録される', () => {
    const tracks = parseMidi(Buffer.from(writeMidi({
      header: { format: 0, numTracks: 1, ticksPerBeat: 480 },
      tracks: [[
        { deltaTime: 0,   type: 'noteOn',  channel: 0, noteNumber: 60, velocity: 100 },
        { deltaTime: 0,   type: 'noteOn',  channel: 0, noteNumber: 64, velocity: 90, running: true },
        { deltaTime: 480, type: 'noteOff', channel: 0, noteNumber: 60, velocity: 0   },
        { deltaTime: 0,   type: 'noteOff', channel: 0, noteNumber: 64, velocity: 0, running: true },
        { deltaTime: 0,   meta: true, type: 'endOfTrack' },
      ]]
    }))).tracks;

    const result = rawToEditor(tracks);
    const note60 = result[0][0] as NoteEditorEvent;
    const note64 = result[0][1] as NoteEditorEvent;

    assert.strictEqual(note60._onRunning,  false);
    assert.strictEqual(note60._offRunning, false);
    assert.strictEqual(note64._onRunning,  true);
    assert.strictEqual(note64._offRunning, true);
  });

  it('多音重複: 同ch・同ノートのNoteOnが重なる場合は FIFO でペアリングする', () => {
    const tracks = parseMidi(Buffer.from(writeMidi({
      header: { format: 0, numTracks: 1, ticksPerBeat: 480 },
      tracks: [[
        { deltaTime: 0,   type: 'noteOn',  channel: 0, noteNumber: 60, velocity: 100 }, // 1st On
        { deltaTime: 240, type: 'noteOn',  channel: 0, noteNumber: 60, velocity: 80  }, // 2nd On (重複)
        { deltaTime: 240, type: 'noteOff', channel: 0, noteNumber: 60, velocity: 0   }, // 1st Off
        { deltaTime: 240, type: 'noteOff', channel: 0, noteNumber: 60, velocity: 0   }, // 2nd Off
        { deltaTime: 0,   meta: true, type: 'endOfTrack' },
      ]]
    }))).tracks;

    const result = rawToEditor(tracks);
    const events = result[0].filter(e => e.kind === 'note') as NoteEditorEvent[];
    assert.strictEqual(events.length, 2);
    // 1st: tick=0 → Off tick=480 → gate=480
    assert.strictEqual(events[0].velocity, 100);
    assert.strictEqual(events[0].gate,     480);
    // 2nd: tick=240 → Off tick=720 → gate=480
    assert.strictEqual(events[1].velocity, 80);
    assert.strictEqual(events[1].gate,     480);
  });

  it('孤立 NoteOn: NoteOff が来なければ gate=0 のまま残る', () => {
    const tracks = parseMidi(Buffer.from(writeMidi({
      header: { format: 0, numTracks: 1, ticksPerBeat: 480 },
      tracks: [[
        { deltaTime: 0, type: 'noteOn', channel: 0, noteNumber: 60, velocity: 100 },
        { deltaTime: 0, meta: true, type: 'endOfTrack' },
      ]]
    }))).tracks;

    const result = rawToEditor(tracks);
    const note = result[0][0] as NoteEditorEvent;
    assert.strictEqual(note.kind, 'note');
    assert.strictEqual(note.gate, 0);
  });

  it('孤立 NoteOff: 対応する NoteOn がなければ Passthrough になる', () => {
    const tracks = parseMidi(Buffer.from(writeMidi({
      header: { format: 0, numTracks: 1, ticksPerBeat: 480 },
      tracks: [[
        { deltaTime: 0, type: 'noteOff', channel: 0, noteNumber: 60, velocity: 0 },
        { deltaTime: 0, meta: true, type: 'endOfTrack' },
      ]]
    }))).tracks;

    const result = rawToEditor(tracks);
    const first = result[0][0] as PassthroughEditorEvent;
    assert.strictEqual(first.kind, 'passthrough');
    assert.strictEqual(first.raw.type, 'noteOff');
  });

  it('Passthrough: SysEx / CC / Meta はそのまま保持される', () => {
    const tracks = parseMidi(Buffer.from(writeMidi({
      header: { format: 0, numTracks: 1, ticksPerBeat: 480 },
      tracks: [[
        { deltaTime: 0, type: 'sysEx',      data: [0x7e, 0x7f, 0x09, 0x01] },
        { deltaTime: 0, type: 'controller', channel: 0, controllerType: 7, value: 100 },
        { deltaTime: 0, meta: true, type: 'setTempo', microsecondsPerBeat: 500000 },
        { deltaTime: 0, meta: true, type: 'endOfTrack' },
      ]]
    }))).tracks;

    const result = rawToEditor(tracks);
    assert.ok(result[0].every(e => e.kind === 'passthrough'));
    const types = result[0].map(e => (e as PassthroughEditorEvent).raw.type);
    assert.deepStrictEqual(types, ['sysEx', 'controller', 'setTempo', 'endOfTrack']);
  });

});

// ---------------------------------------------------------------------------
// editorToRaw のテスト
// ---------------------------------------------------------------------------

describe('editorToRaw', () => {

  it('NoteEditorEvent を NoteOn/NoteOff ペアに展開して deltaTime を再計算する', () => {
    const editorTracks = [[
      {
        kind: 'note' as const,
        absoluteTick: 10,
        deltaTime: 10,
        channel: 1,
        noteNumber: 62,
        velocity: 90,
        gate: 240,
        offVelocity: 0,
        _offType: 'noteOff' as const,
        _onRunning: false,
        _offRunning: false,
      },
    ]];
    const raw = editorToRaw(editorTracks)[0];
    // absoluteTick=10 に NoteOn、absoluteTick+gate=250 に NoteOff が来るはず
    assert.strictEqual(raw[0].type,      'noteOn');
    assert.strictEqual(raw[0].deltaTime, 10);
    assert.strictEqual(raw[1].type,      'noteOff');
    assert.strictEqual(raw[1].deltaTime, 240);
  });

  it('_offType:"byte9" は byte9:true の NoteOff として展開される', () => {
    const editorTracks = [[
      {
        kind: 'note' as const,
        absoluteTick: 0,
        deltaTime: 0,
        channel: 0,
        noteNumber: 60,
        velocity: 100,
        gate: 480,
        offVelocity: 0,
        _offType: 'byte9' as const,
        _onRunning: false,
        _offRunning: false,
      },
    ]];
    const raw = editorToRaw(editorTracks)[0];
    const off = raw[1] as any;
    assert.strictEqual(off.type,  'noteOff');
    assert.strictEqual(off.byte9, true);
  });

});

// ---------------------------------------------------------------------------
// 完全往復テスト: rawToEditor → editorToRaw でバイト列が再現される
// ---------------------------------------------------------------------------

describe('変換レイヤー 完全往復テスト', () => {

  function roundtrip(midiData: Parameters<typeof writeMidi>[0]): void {
    const originalBytes = writeMidi(midiData);
    const parsed = parseMidi(Buffer.from(originalBytes));
    const editorEvents = rawToEditor(parsed.tracks);
    const restoredTracks = editorToRaw(editorEvents);
    const restoredBytes = writeMidi({ ...parsed, tracks: restoredTracks });
    assert.strictEqual(toHex(restoredBytes), toHex(originalBytes));
  }

  it('NoteOn/NoteOff + メタイベント', () => roundtrip({
    header: { format: 0, numTracks: 1, ticksPerBeat: 480 },
    tracks: [[
      { deltaTime: 0,   meta: true, type: 'trackName', text: 'Piano' },
      { deltaTime: 0,   meta: true, type: 'setTempo', microsecondsPerBeat: 500000 },
      { deltaTime: 0,   type: 'noteOn',  channel: 0, noteNumber: 60, velocity: 100 },
      { deltaTime: 480, type: 'noteOff', channel: 0, noteNumber: 60, velocity: 0   },
      { deltaTime: 0,   meta: true, type: 'endOfTrack' },
    ]]
  }));

  it('byte9 (NoteOn-v0) の往復', () => roundtrip({
    header: { format: 0, numTracks: 1, ticksPerBeat: 480 },
    tracks: [[
      { deltaTime: 0,   type: 'noteOn', channel: 0, noteNumber: 60, velocity: 100 },
      { deltaTime: 480, type: 'noteOn', channel: 0, noteNumber: 60, velocity: 0   }, // NoteOn-v0
      { deltaTime: 0,   meta: true, type: 'endOfTrack' },
    ]]
  }));

  it('running status の往復', () => roundtrip({
    header: { format: 0, numTracks: 1, ticksPerBeat: 480 },
    tracks: [[
      { deltaTime: 0,   type: 'noteOn',  channel: 0, noteNumber: 60, velocity: 100 },
      { deltaTime: 0,   type: 'noteOn',  channel: 0, noteNumber: 64, velocity: 90, running: true },
      { deltaTime: 480, type: 'noteOff', channel: 0, noteNumber: 60, velocity: 0   },
      { deltaTime: 0,   type: 'noteOff', channel: 0, noteNumber: 64, velocity: 0, running: true },
      { deltaTime: 0,   meta: true, type: 'endOfTrack' },
    ]]
  }));

  it('SysEx / CC を含む往復', () => roundtrip({
    header: { format: 0, numTracks: 1, ticksPerBeat: 480 },
    tracks: [[
      { deltaTime: 0,   type: 'sysEx',       data: [0x7e, 0x7f, 0x09, 0x01] },
      { deltaTime: 0,   type: 'controller',  channel: 0, controllerType: 7, value: 100 },
      { deltaTime: 0,   type: 'noteOn',  channel: 0, noteNumber: 60, velocity: 100 },
      { deltaTime: 480, type: 'noteOff', channel: 0, noteNumber: 60, velocity: 0   },
      { deltaTime: 0,   meta: true, type: 'endOfTrack' },
    ]]
  }));

  it('多音重複の往復', () => roundtrip({
    header: { format: 0, numTracks: 1, ticksPerBeat: 480 },
    tracks: [[
      { deltaTime: 0,   type: 'noteOn',  channel: 0, noteNumber: 60, velocity: 100 },
      { deltaTime: 240, type: 'noteOn',  channel: 0, noteNumber: 60, velocity: 80  },
      { deltaTime: 240, type: 'noteOff', channel: 0, noteNumber: 60, velocity: 0   },
      { deltaTime: 240, type: 'noteOff', channel: 0, noteNumber: 60, velocity: 0   },
      { deltaTime: 0,   meta: true, type: 'endOfTrack' },
    ]]
  }));

  it('Type1 複数トラックの往復', () => roundtrip({
    header: { format: 1, numTracks: 2, ticksPerBeat: 480 },
    tracks: [
      [
        { deltaTime: 0, meta: true, type: 'setTempo', microsecondsPerBeat: 500000 },
        { deltaTime: 0, meta: true, type: 'endOfTrack' },
      ],
      [
        { deltaTime: 0,   meta: true, type: 'trackName', text: 'Piano' },
        { deltaTime: 0,   type: 'noteOn',  channel: 0, noteNumber: 60, velocity: 100 },
        { deltaTime: 480, type: 'noteOff', channel: 0, noteNumber: 60, velocity: 0   },
        { deltaTime: 0,   meta: true, type: 'endOfTrack' },
      ],
    ]
  }));

});
