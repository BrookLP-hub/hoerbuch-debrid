'use strict';

// Sortiert bekannte ROM-Dateien anhand der Endung in System-Unterordner.
// Unbekannte oder mehrdeutige Endungen (z.B. .iso) bleiben im ROM-Ordner.

const MAP = {
  NES: ['nes', 'fds', 'unf'],
  SNES: ['smc', 'sfc', 'fig', 'swc'],
  N64: ['z64', 'n64', 'v64'],
  GB: ['gb'],
  GBC: ['gbc'],
  GBA: ['gba'],
  MegaDrive: ['md', 'gen', 'smd'],
  MasterSystem: ['sms'],
  GameGear: ['gg'],
  Dreamcast: ['cdi', 'gdi'],
  PlayStation: ['chd', 'cue', 'pbp', 'm3u'],
  PSP: ['cso'],
  GameCube: ['gcm', 'ngc', 'rvz'],
  Wii: ['wbfs']
};

function romFolderFor(fileName) {
  const m = String(fileName || '').toLowerCase().match(/\\.([a-z0-9]+)$/);
  if (!m) return '';
  const ext = m[1];
  for (const sys of Object.keys(MAP)) {
    if (MAP[sys].indexOf(ext) !== -1) return sys;
  }
  return '';
}

module.exports = { romFolderFor: romFolderFor };
