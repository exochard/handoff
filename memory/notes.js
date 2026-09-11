#!/usr/bin/env node
'use strict';

/**
 * Model-authored notes (Astra pattern) — the notes-file convention half
 * of the plumbing. Storage (the episode notes field and
 * capture.appendNote) lives in the core; this module owns the companion
 * FILE the agent maintains mid-session:
 *
 *   <projectRoot>/.handoff/notes.md   — one timestamped note per line
 *
 * The convention: an agent that wants to leave durable observations for
 * the NEXT session appends them to this file as it works (the instruction
 * wiring that tells agents to do so is the hook layer's job, next task).
 * At SessionEnd, foldNotesFile() reads the file, pushes every line into
 * the current episode's notes through capture.appendNote, and truncates
 * the file — the fold is mechanical, so the file never accumulates
 * unbounded stale notes.
 */

const fs = require('fs');
const path = require('path');
const capture = require('./capture.js');

function notesPath(projectRoot) {
  return path.join(projectRoot, '.handoff', 'notes.md');
}

function appendNoteFile(projectRoot, text, now = new Date().toISOString()) {
  const line = String(text || '').trim();
  if (line === '') throw new Error('notes.appendNoteFile: text is required');
  const file = notesPath(projectRoot);
  fs.mkdirSync(path.dirname(file), { recursive: true });
  fs.appendFileSync(file, `[${now}] ${line}\n`, 'utf8');
  return file;
}

function readNotesFile(projectRoot) {
  try {
    return fs.readFileSync(notesPath(projectRoot), 'utf8');
  } catch {
    return null;
  }
}

/**
 * Fold the notes file into the current episode and truncate it. Returns
 * { folded, episodeId, file } — folded is 0 when the file is absent or
 * empty (the file is left untouched in that case, not recreated).
 */
function foldNotesFile(store, { projectRoot, project, now } = {}) {
  const raw = readNotesFile(projectRoot);
  const file = notesPath(projectRoot);
  if (raw === null || raw.trim() === '') {
    return { folded: 0, episodeId: null, file };
  }
  const lines = raw.split('\n').map((l) => l.trim()).filter((l) => l !== '');
  let episodeId = null;
  let folded = 0;
  for (const line of lines) {
    const episode = capture.appendNote(store, { project, text: line, now });
    episodeId = episode.id;
    folded += 1;
  }
  fs.writeFileSync(file, '', 'utf8');
  return { folded, episodeId, file };
}

module.exports = { notesPath, appendNoteFile, readNotesFile, foldNotesFile };
