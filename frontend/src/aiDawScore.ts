export type Instrument = 'drums' | 'synth' | 'piano';
export type Phrase = {
  pattern: string; step_beats?: number; gate?: number; swing?: number; velocity?: number;
  repeat?: number; start_beat?: number; transpose?: number; source_instrument?: Instrument; source_id?: string;
};
export type Part = Phrase & { name: string; instrument: string; volume_db?: number; pan?: number };
export type TrackEdit = { track: string } & (
  | { action: 'mix'; volume_db?: number; pan?: number; mute?: boolean; solo?: boolean }
  | { action: 'rename'; name: string }
  | { action: 'transpose'; semitones: number; clip?: string }
  | { action: 'write'; phrase: Phrase; clip?: string; name?: string }
);
export type Playback = { bpm?: number; meter?: string; loop?: false | { from: number; to: number }; seek_beat?: number; play?: boolean };
export type Arrangement = { parts: Part[]; bpm?: number; audition?: 'play' | 'loop' };
export type SoundChange = { track: string } & (
  | { action: 'effect'; effect: string }
  | { action: 'bypass'; slot: number; bypass: boolean }
  | { action: 'instrument'; instrument: string }
);
export type ScoreNote = { pitch: number; beat: number; length: number; velocity: number };

const drums: Record<string, number> = {
  kick: 36, rim: 37, snare: 38, clap: 39, hat: 42, pedalhat: 44, openhat: 46,
  lowtom: 41, tom: 45, hightom: 50, crash: 49, ride: 51,
};
export function hasDrumNames(pattern: string): boolean {
  return pattern.toLowerCase().split(/[\s|+:]+/).some(token => Object.prototype.hasOwnProperty.call(drums, token));
}

const pitchClasses: Record<string, number> = { C: 0, D: 2, E: 4, F: 5, G: 7, A: 9, B: 11 };

function pitchNumber(token: string, instrument: Instrument): number {
  const drum = token.toLowerCase();
  if (instrument === 'drums' && Object.prototype.hasOwnProperty.call(drums, drum)) return drums[drum]!;
  const named = /^([a-g])([#♯b♭]?)(-?\d)$/i.exec(token);
  let value = Number.NaN;
  if (/^\d{1,3}$/.test(token)) value = Number(token);
  if (named) {
    const accidental = named[2] || '';
    const offset = ['#', '♯'].includes(accidental) ? 1 : ['b', '♭'].includes(accidental.toLowerCase()) ? -1 : 0;
    value = (Number(named[3]) + 1) * 12 + pitchClasses[named[1]!.toUpperCase()]! + offset;
  }
  if (!Number.isInteger(value) || value < 0 || value > 127) throw new Error('Ungültige Tonhöhe oder Drum im Pattern: ' + token);
  return value;
}

export function readPhrase(phrase: Phrase, instrument: Instrument) {
  if (phrase.source_instrument && (phrase.source_instrument === 'drums') !== (instrument === 'drums')) {
    throw new Error('Ein Drum-Pattern benötigt ein Schlagzeug, eine tonale Phrase ein Melodieinstrument.');
  }
  if (instrument === 'drums' && phrase.transpose) throw new Error('Transponieren würde die Drums im Kit vertauschen.');
  const tokens = phrase.pattern.trim().split(/\s+|\|/).filter(Boolean);
  if (!tokens.length || tokens.length > 512) throw new Error('Ein Pattern benötigt 1 bis 512 Schritte.');
  const step = phrase.step_beats ?? 0.5, swing = phrase.swing ?? 0, gate = phrase.gate ?? 0.85;
  const at = (index: number) => (index + (index < tokens.length && index % 2 ? swing : 0)) * step;
  const notes: ScoreNote[] = [];
  for (let index = 0; index < tokens.length; index++) {
    const token = tokens[index]!;
    if (token === '.') continue;
    if (token === '-') throw new Error('Ein Haltezeichen benötigt eine vorausgehende Note.');
    const match = /^([^:]+)(?::(\d{1,3}))?$/.exec(token);
    if (!match) throw new Error('Ungültiger Pattern-Schritt: ' + token);
    const velocity = match[2] === undefined ? phrase.velocity ?? 88 : Number(match[2]);
    if (velocity < 1 || velocity > 127) throw new Error('Anschlagstärke außerhalb von 1–127: ' + token);
    const pitches = match[1]!.split('+').map(p => pitchNumber(p, instrument));
    if (pitches.length > 12 || new Set(pitches).size !== pitches.length) throw new Error('Ungültiger Akkord: ' + token);
    const start = at(index);
    while (tokens[index + 1] === '-') index++;
    const length = at(index) - start + (at(index + 1) - at(index)) * gate;
    for (const original of pitches) {
      const pitch = original + (phrase.transpose ?? 0);
      if (pitch < 0 || pitch > 127) throw new Error('Transponierte Note außerhalb des MIDI-Bereichs.');
      notes.push({ pitch, beat: start, length, velocity });
    }
  }
  if (!notes.length) throw new Error('Das Pattern enthält keine spielbare Note.');
  return { notes, beats: tokens.length * step };
}
