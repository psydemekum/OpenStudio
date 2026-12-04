import type { MIDIClip, MIDIEvent } from './store/useDAWStore';
import { sortMIDIEvents } from './utils/midiNotes';
import { readPhrase, type Instrument, type Phrase } from './aiDawScore';

declare module './store/useDAWStore' {
  interface MIDIClip { musicLibrary?: { id: string; transpose: number } }
}

export function makeMusicClip(phrase: Phrase, instrument: Instrument, name: string, bpm: number, color: string): MIDIClip {
  const { notes, beats } = readPhrase(phrase, instrument);
  const second = 60 / bpm;
  const repeats = phrase.repeat ?? 1;
  if (notes.length * repeats > 16384) throw new Error('Das Pattern überschreitet 16.384 gespielte Noten pro Clip.');
  const channel = instrument === 'drums' ? 10 : 1;
  const events: MIDIEvent[] = [];
  for (const { pitch, beat, length, velocity } of notes) {
    events.push({ type: 'noteOn', note: pitch, timestamp: beat * second, velocity, channel },
      { type: 'noteOff', note: pitch, timestamp: (beat + length) * second, velocity: 0, channel });
  }
  return { id: crypto.randomUUID(), name, color, startTime: (phrase.start_beat ?? 0) * second,
    duration: beats * second * repeats, sourceLength: beats * second, loopLength: beats * second,
    loopEnabled: repeats > 1, events: sortMIDIEvents(events),
    ...(phrase.source_id && { musicLibrary: { id: phrase.source_id, transpose: phrase.transpose ?? 0 } }) };
}
