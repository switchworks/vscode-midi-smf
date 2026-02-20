import * as assert from 'assert';
import { parseMidi, writeMidi } from 'midi-file';

function toHex(bytes: number[]): string {
  return Buffer.from(bytes).toString('hex');
}

describe('midi-file 往復テスト（非破壊確認）', () => {

  it('Type0 最小SMF: NoteOn/NoteOff + メタイベント', () => {
    const original = writeMidi({
      header: { format: 0, numTracks: 1, ticksPerBeat: 480 },
      tracks: [[
        { deltaTime: 0, meta: true, type: 'trackName', text: 'Track 1' },
        { deltaTime: 0, meta: true, type: 'setTempo', microsecondsPerBeat: 500000 },
        { deltaTime: 0, type: 'noteOn', channel: 0, noteNumber: 60, velocity: 100 },
        { deltaTime: 480, type: 'noteOff', channel: 0, noteNumber: 60, velocity: 0 },
        { deltaTime: 0, meta: true, type: 'endOfTrack' },
      ]]
    });
    const roundtripped = writeMidi(parseMidi(Buffer.from(original)));
    assert.strictEqual(toHex(roundtripped), toHex(original));
  });

  it('running status: 複数NoteOnの連続', () => {
    const original = writeMidi({
      header: { format: 0, numTracks: 1, ticksPerBeat: 480 },
      tracks: [[
        { deltaTime: 0, type: 'noteOn', channel: 0, noteNumber: 60, velocity: 100 },
        { deltaTime: 0, type: 'noteOn', channel: 0, noteNumber: 64, velocity: 100, running: true },
        { deltaTime: 480, type: 'noteOff', channel: 0, noteNumber: 60, velocity: 0 },
        { deltaTime: 0, type: 'noteOff', channel: 0, noteNumber: 64, velocity: 0, running: true },
        { deltaTime: 0, meta: true, type: 'endOfTrack' },
      ]]
    });
    const roundtripped = writeMidi(parseMidi(Buffer.from(original)));
    assert.strictEqual(toHex(roundtripped), toHex(original));
  });

  it('NoteOn velocity=0 (byte9エンコード: 0x9n チャンネルでNoteOffを書く)', () => {
    // writeMidi に { type:'noteOn', velocity:0 } を渡すと
    // 0x9nステータスバイト+velocity=0 のバイト列になる。
    // parseMidi はこれを { type:'noteOff', byte9:true } として返す。
    // 再度 writeMidi するとバイト列が再現されることを確認する。
    const original = writeMidi({
      header: { format: 0, numTracks: 1, ticksPerBeat: 480 },
      tracks: [[
        { deltaTime: 0, type: 'noteOn', channel: 0, noteNumber: 60, velocity: 100 },
        { deltaTime: 480, type: 'noteOn', channel: 0, noteNumber: 60, velocity: 0 },
        { deltaTime: 0, meta: true, type: 'endOfTrack' },
      ]]
    });
    const parsed = parseMidi(Buffer.from(original));
    // parseMidi が byte9:true のNoteOffとして返すことを確認
    const offEvent = parsed.tracks[0][1] as any;
    assert.strictEqual(offEvent.type, 'noteOff');
    assert.strictEqual(offEvent.byte9, true);
    // バイト列が完全に再現されることを確認
    const roundtripped = writeMidi(parsed);
    assert.strictEqual(toHex(roundtripped), toHex(original));
  });

  it('SysEx (GM System On) を含むSMF', () => {
    const original = writeMidi({
      header: { format: 0, numTracks: 1, ticksPerBeat: 480 },
      tracks: [[
        { deltaTime: 0, type: 'sysEx', data: [0x7e, 0x7f, 0x09, 0x01] },
        { deltaTime: 0, type: 'noteOn', channel: 0, noteNumber: 60, velocity: 100 },
        { deltaTime: 480, type: 'noteOff', channel: 0, noteNumber: 60, velocity: 0 },
        { deltaTime: 0, meta: true, type: 'endOfTrack' },
      ]]
    });
    const roundtripped = writeMidi(parseMidi(Buffer.from(original)));
    assert.strictEqual(toHex(roundtripped), toHex(original));
  });

  it('Type1: テンポトラック + ノートトラック', () => {
    const original = writeMidi({
      header: { format: 1, numTracks: 2, ticksPerBeat: 480 },
      tracks: [
        [
          { deltaTime: 0, meta: true, type: 'setTempo', microsecondsPerBeat: 500000 },
          { deltaTime: 0, meta: true, type: 'endOfTrack' },
        ],
        [
          { deltaTime: 0, meta: true, type: 'trackName', text: 'Piano' },
          { deltaTime: 0, type: 'noteOn', channel: 0, noteNumber: 60, velocity: 100 },
          { deltaTime: 480, type: 'noteOff', channel: 0, noteNumber: 60, velocity: 0 },
          { deltaTime: 0, meta: true, type: 'endOfTrack' },
        ],
      ]
    });
    const roundtripped = writeMidi(parseMidi(Buffer.from(original)));
    assert.strictEqual(toHex(roundtripped), toHex(original));
  });

  it('CC / Program Change を含むSMF', () => {
    const original = writeMidi({
      header: { format: 0, numTracks: 1, ticksPerBeat: 480 },
      tracks: [[
        { deltaTime: 0, type: 'programChange', channel: 0, programNumber: 0 },
        { deltaTime: 0, type: 'controller', channel: 0, controllerType: 7, value: 100 },
        { deltaTime: 0, type: 'noteOn', channel: 0, noteNumber: 60, velocity: 100 },
        { deltaTime: 480, type: 'noteOff', channel: 0, noteNumber: 60, velocity: 0 },
        { deltaTime: 0, meta: true, type: 'endOfTrack' },
      ]]
    });
    const roundtripped = writeMidi(parseMidi(Buffer.from(original)));
    assert.strictEqual(toHex(roundtripped), toHex(original));
  });

  it('多音重複: 同チャンネル・同ノートのNoteOnが重なるケース', () => {
    const original = writeMidi({
      header: { format: 0, numTracks: 1, ticksPerBeat: 480 },
      tracks: [[
        { deltaTime: 0, type: 'noteOn', channel: 0, noteNumber: 60, velocity: 100 },
        { deltaTime: 240, type: 'noteOn', channel: 0, noteNumber: 60, velocity: 80 }, // 2nd NoteOn同じ音
        { deltaTime: 240, type: 'noteOff', channel: 0, noteNumber: 60, velocity: 0 }, // 1st のOff
        { deltaTime: 240, type: 'noteOff', channel: 0, noteNumber: 60, velocity: 0 }, // 2nd のOff
        { deltaTime: 0, meta: true, type: 'endOfTrack' },
      ]]
    });
    const roundtripped = writeMidi(parseMidi(Buffer.from(original)));
    assert.strictEqual(toHex(roundtripped), toHex(original));
  });

});
