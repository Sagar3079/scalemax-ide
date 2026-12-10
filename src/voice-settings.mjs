/**
 * The voice settings (Preferences > Voice), cleaned: src/domain.mjs normalizeSettings keeps them
 * with the others, src/voice.mjs and src/voice-ui.js use them. No page, no imports.
 */

/** The push-to-talk keys a person can pick ('default' is ⌘⇧Space on a Mac, Ctrl+Space elsewhere). */
export const PTT_SHORTCUTS = Object.freeze(['default', 'ctrl-space', 'mod-shift-space', 'alt-space', 'off']);

const VOICE_ID = /^smv_[0-9a-f]{10}$/;
/** The voice main uses when none is picked (lib/voice.cjs DEFAULT_VOICE; English, female). */
export const DEFAULT_VOICE_ID = 'smv_398fd146e4';

/** { voiceId, voiceSpeed, voiceAutoSend, voiceReadAloud, voiceShortcut } from whatever was stored. */
export function voiceSettings(value) {
  const source = value && typeof value === 'object' ? value : {};
  const speed = typeof source.voiceSpeed === 'string' && source.voiceSpeed.trim() ? Number(source.voiceSpeed) : source.voiceSpeed;
  return {
    voiceId: typeof source.voiceId === 'string' && VOICE_ID.test(source.voiceId) ? source.voiceId : '',
    voiceSpeed: typeof speed === 'number' && Number.isFinite(speed) && speed >= 0.6 && speed <= 1.5 ? Math.round(speed * 20) / 20 : 1,
    voiceAutoSend: source.voiceAutoSend === true,
    voiceReadAloud: source.voiceReadAloud === true,
    voiceShortcut: PTT_SHORTCUTS.includes(source.voiceShortcut) ? source.voiceShortcut : 'default',
  };
}
