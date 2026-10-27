#!/usr/bin/env node
'use strict';

/**
 * The total injection ceiling.
 *
 * Per-section caps existed before this; a total did not. A 46k-char HANDOFF.md
 * measured 11,631 injected chars (~2,900 tokens) at every single session start,
 * which turns the plugin that exists to spare tokens into a standing tax. The
 * archive removal in 02d8109 correctly said append-only archiving "just
 * relocates unbounded growth" — but the growth then moved back into the main
 * file and nothing bounded what it cost to read.
 *
 * Trim order is deliberate: Next Step and What NOT to Retry are what a resuming
 * session actually needs, so they lose characters last.
 */

const assert = require('assert');
const fs = require('fs');
const os = require('os');
const path = require('path');
const { execFileSync, spawnSync } = require('child_process');

const SCRIPT = path.join(__dirname, '..', '..', 'hooks', 'scripts', 'session-start.js');
const DEFAULT_CEILING = 4000;

let failures = 0;
function test(name, fn) {
  try { fn(); console.log(`  ok - ${name}`); }
  catch (e) { failures += 1; console.error(`  FAIL - ${name}\n    ${e.message}`); }
}

const PARA = 'This is a realistic paragraph of handoff prose that a session would actually write '
  + 'when recording what happened and why it mattered to the next person. ';

function section(name, repeats) {
  return `## ${name}\n\n${PARA.repeat(repeats)}\n\n`;
}

function repoWith(handoff) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'handoff-ceiling-'));
  execFileSync('git', ['init', '-q'], { cwd: dir });
  fs.writeFileSync(path.join(dir, 'HANDOFF.md'), handoff, 'utf8');
  execFileSync('git', ['add', '-A'], { cwd: dir });
  execFileSync('git', ['-c', 'user.email=t@t', '-c', 'user.name=t', 'commit', '-qm', 'init'], { cwd: dir });
  return dir;
}

function inject(dir, env) {
  const result = spawnSync('node', [SCRIPT], {
    input: JSON.stringify({ cwd: dir }),
    encoding: 'utf8',
    env: { ...process.env, HANDOFF_DISABLE_POST_COMMIT_HOOK: '1', HANDOFF_MEMORY: 'off', ...(env || {}) },
  });
  if (!result.stdout || result.stdout.trim() === '') return '';
  return JSON.parse(result.stdout).hookSpecificOutput.additionalContext;
}

const FRONTMATTER = '---\nschema_version: 2\nupdated: 2026-08-06T12:00:00Z\nstatus: in-progress\n---\n\n';

function bloated() {
  return FRONTMATTER
    + section('Goal', 40) + section('Current State', 40) + section('What NOT to Retry', 40)
    + section('Decisions Made', 40) + section('Open Questions / Blockers', 40)
    + section('Next Step', 40) + '## Session Log\n\n'
    + Array.from({ length: 20 }, (unused, i) => `- [2026-08-${i + 1}] — ${PARA.repeat(3)}`).join('\n');
}

const SMALL = FRONTMATTER
  + '## Goal\n\nShip the ceiling.\n\n'
  + '## Current State\n\nMigration landed.\n\n'
  + '## What NOT to Retry\n\nDo not rename MARKER_* without the legacy read path.\n\n'
  + '## Decisions Made\n\nCeiling is 4000 chars.\n\n'
  + '## Open Questions / Blockers\n\nNone.\n\n'
  + '## Next Step\n\nSplit the oversized test file.\n\n'
  + '## Session Log\n\n- [2026-08-06] — did the thing\n';

test('a bloated file is held under the default ceiling', () => {
  const context = inject(repoWith(bloated()));
  assert.ok(context.length > 0, 'something was injected');
  assert.ok(
    context.length <= DEFAULT_CEILING,
    `injected ${context.length} chars, ceiling ${DEFAULT_CEILING}`
  );
});

test('a small file is untouched by the ceiling', () => {
  const context = inject(repoWith(SMALL));
  assert.ok(context.includes('Split the oversized test file'), 'Next Step present in full');
  assert.ok(context.includes('legacy read path'), 'What NOT to Retry present in full');
  assert.ok(context.length < DEFAULT_CEILING, 'well under the ceiling, so nothing was trimmed');
});

test('Next Step and What NOT to Retry survive trimming', () => {
  const context = inject(repoWith(bloated()));
  assert.ok(/## Next Step/.test(context), 'Next Step heading kept');
  assert.ok(/## What NOT to Retry/.test(context), 'What NOT to Retry heading kept');
});

test('Goal gives up characters before the two priority sections do', () => {
  const context = inject(repoWith(bloated()));
  const chunk = (heading) => {
    const m = context.split(`## ${heading}`)[1];
    return m ? m.split('\n## ')[0].length : 0;
  };
  assert.ok(
    chunk('Goal') <= chunk('Next Step'),
    `Goal kept ${chunk('Goal')} chars against Next Step's ${chunk('Next Step')}`
  );
});

test('the ceiling is env-overridable like the other two limits', () => {
  const dir = repoWith(bloated());
  const tight = inject(dir, { HANDOFF_MAX_INJECT_CHARS: '1500' });
  assert.ok(tight.length <= 1500, `injected ${tight.length} against an override of 1500`);

  const loose = inject(dir, { HANDOFF_MAX_INJECT_CHARS: '9000' });
  assert.ok(loose.length > tight.length, 'a higher ceiling injects more');
  assert.ok(loose.length <= 9000);
});

test('a nonsense override falls back to the default rather than disabling the cap', () => {
  const context = inject(repoWith(bloated()), { HANDOFF_MAX_INJECT_CHARS: 'banana' });
  assert.ok(context.length <= DEFAULT_CEILING, `injected ${context.length}`);
});

test('trimming says so rather than silently dropping text', () => {
  const context = inject(repoWith(bloated()));
  assert.ok(
    /truncated|withheld|trimmed/i.test(context),
    'graceful degradation means naming what was cut, never dropping it in silence'
  );
});

// A trimmed section keeps its head: a numbered Next Step leads with step 1,
// a ranked shortlist with its best hit. Only Session Log, newest at the
// bottom, keeps its tail.
function ordered() {
  const steps = Array.from({ length: 30 }, (unused, i) => `${i + 1}. ${i === 0 ? 'FIRST-STEP ' : ''}${PARA}`);
  const log = Array.from({ length: 30 }, (unused, i) =>
    `- [2026-08-${String(i + 1).padStart(2, '0')}] ${i === 0 ? 'OLDEST-ENTRY ' : ''}${i === 29 ? 'NEWEST-ENTRY ' : ''}${PARA}`);
  const fenced = ['Opening line of the goal, GOAL-HEAD.', '<<<notes f00d', ...Array.from({ length: 30 }, () => PARA), '>>>notes f00d', 'Goal tail.'];
  return FRONTMATTER
    + `## Goal\n\n${fenced.join('\n')}\n\n`
    + section('Current State', 40) + section('What NOT to Retry', 40)
    + section('Decisions Made', 40) + section('Open Questions / Blockers', 40)
    + `## Next Step\n\n${steps.join('\n')}\n\n`
    + `## Session Log\n\n${log.join('\n')}\n`;
}

function sectionOf(context, heading) {
  const m = context.split(`## ${heading}\n`)[1];
  return m ? m.split('\n## ')[0] : '';
}

test('a trimmed Next Step keeps step 1, not its last lines', () => {
  const next = sectionOf(inject(repoWith(ordered())), 'Next Step');
  assert.ok(/trimmed/.test(next), 'Next Step was trimmed in this fixture');
  assert.ok(next.includes('FIRST-STEP'), next.slice(0, 300));
});

test('a trimmed Session Log keeps its newest entry', () => {
  const log = sectionOf(inject(repoWith(ordered())), 'Session Log');
  assert.ok(log.includes('NEWEST-ENTRY'), log.slice(-300));
  assert.ok(!log.includes('OLDEST-ENTRY'), 'the oldest entry is what goes');
});

test('trimming keeps a data fence closed and says it trimmed once', () => {
  const goal = sectionOf(inject(repoWith(ordered())), 'Goal');
  assert.ok(goal.includes('GOAL-HEAD'), goal.slice(0, 300));
  const opens = goal.split('\n').filter((l) => l === '<<<notes f00d').length;
  const closes = goal.split('\n').filter((l) => l === '>>>notes f00d').length;
  assert.strictEqual(opens, closes, `fence lines unpaired: ${opens} open, ${closes} close`);
  if (opens) assert.ok(goal.indexOf('<<<notes f00d') < goal.indexOf('>>>notes f00d'), 'opener before closer');
  assert.ok(!goal.includes('<<<notes f00d\n>>>notes f00d'), 'an empty fence is dropped, not shown');
  assert.strictEqual((goal.match(/\[trimmed to fit/g) || []).length, 1, 'one trim note however many passes ran');
});

test('the savings line still reports real numbers after trimming', () => {
  const context = inject(repoWith(bloated()));
  const match = context.match(/Injected (\d+) chars/i) || context.match(/(\d+) chars? into context/i);
  assert.ok(match, `expected a savings line, got:\n${context.slice(-400)}`);
  const claimed = Number(match[1]);
  assert.ok(
    Math.abs(claimed - context.length) < context.length * 0.2,
    `savings line claims ${claimed} chars but the payload is ${context.length}`
  );
});

// Every path through session-start is under the ceiling, including the
// ones that do not parse as a v2 digest: a legacy file, a CRLF or BOM file,
// an empty frontmatter block. These used to fall through to the legacy
// path, which injected up to 20,000 chars.
const LONG_PROSE = '## Notes\n\n' + PARA.repeat(160);
for (const [name, content] of [
  ['legacy (no frontmatter)', '# HANDOFF\n\n' + LONG_PROSE],
  ['CRLF line endings', bloated().replace(/\n/g, '\r\n')],
  ['a byte-order mark', '﻿' + bloated()],
  ['an empty frontmatter block', '---\n---\n\n' + LONG_PROSE],
]) {
  test(`${name}: held under the default ceiling`, () => {
    assert.ok(content.length > 20000, `fixture is ${content.length} chars`);
    const context = inject(repoWith(content));
    assert.ok(context.length > 0, 'something was injected');
    assert.ok(context.length <= DEFAULT_CEILING, `injected ${context.length} chars`);
  });
}

test('a truncated legacy file keeps its closing fence', () => {
  const context = inject(repoWith('# HANDOFF\n\n' + LONG_PROSE));
  assert.ok(context.includes('--- end HANDOFF.md'), context.slice(-300));
  assert.ok(!context.includes('truncated at the injection ceiling — read HANDOFF.md'), 'fitted before the backstop');
});

test('CRLF and BOM files are read as v2 digests, not legacy', () => {
  for (const content of [bloated().replace(/\n/g, '\r\n'), '﻿' + bloated()]) {
    const context = inject(repoWith(content));
    assert.ok(!context.includes('legacy format injected'), context.slice(0, 120));
  }
});

// The withheld note and the savings line carry the file path and are
// appended after fitting; with a long TMPDIR a fixed slack for them ran
// out and the backstop cut the closing fence off.
test('a 200-char project path still fits by measurement, fence intact', () => {
  const base = path.join(os.tmpdir(), 'handoff-long-');
  const long = base + 'p'.repeat(Math.max(1, 200 - base.length));
  fs.mkdirSync(long, { recursive: true });
  try {
    const dir = fs.mkdtempSync(path.join(long, 'r-'));
    execFileSync('git', ['init', '-q'], { cwd: dir });
    fs.writeFileSync(path.join(dir, 'HANDOFF.md'), bloated(), 'utf8');
    for (const ceiling of ['4000', '2500']) {
      const context = inject(dir, { HANDOFF_MAX_INJECT_CHARS: ceiling });
      assert.ok(context.length <= Number(ceiling), `injected ${context.length} chars`);
      assert.ok(!context.includes('[truncated at the injection ceiling — read HANDOFF.md'), `backstop fired at ${ceiling}`);
      assert.match(context, /--- end HANDOFF\.md digest \(fence [0-9a-f]+\) ---/);
      assert.match(context, /Not shown this run/);
      assert.match(context, /Injected \d+ chars/);
    }
  } finally {
    fs.rmSync(long, { recursive: true, force: true });
  }
});

// Digest fields sit in the always-kept part of the payload. A 6,000-char
// goal once pushed the payload past the ceiling, and the backstop cut the
// closing fence, the withheld note and the savings line.
function digestWith(fields) {
  return '---\n' + Object.entries(fields).map(([k, v]) => `${k}: ${v}`).join('\n') + '\n---\n\n'
    + bloated().slice(FRONTMATTER.length);
}

for (const [name, fields] of [
  ['a 6,000-char goal', { schema_version: 1, status: 'in-progress', goal: 'g'.repeat(6000) }],
  ['every digest field at 6,000 chars', {
    schema_version: 1, project: 'p'.repeat(6000), status: 's'.repeat(6000), branch: 'b'.repeat(6000),
    goal: 'g'.repeat(6000), next_step: 'n'.repeat(6000), last_updated: 'u'.repeat(6000),
  }],
]) {
  test(`${name}: the closing fence, withheld note and savings line always land`, () => {
    for (const ceiling of ['4000', '2500']) {
      const context = inject(repoWith(digestWith(fields)), { HANDOFF_MAX_INJECT_CHARS: ceiling });
      assert.ok(context.length <= Number(ceiling), `injected ${context.length} chars at ${ceiling}`);
      assert.match(context, /--- end HANDOFF\.md digest \(fence [0-9a-f]+\) ---/, `closing fence at ${ceiling}`);
      assert.match(context, /Not shown this run/, `withheld note at ${ceiling}`);
      assert.match(context, /Injected \d+ chars/, `savings line at ${ceiling}`);
      assert.ok(!context.includes('g'.repeat(401)), 'a digest field is capped');
    }
  });
}

// A ceiling too small for the framing used to be met by slicing the finished
// string, which lost the closing fence and left digest text outside it. Each
// sweep forces every shape: a cut body inside the fence, and no fence at all.
const MARK = 'BODYMARK7731';
const OPEN_RE = /^--- HANDOFF\.md (?:digest )?\(data, fence [0-9a-f]+\) ---$/gm;
const CLOSE_RE = /^--- end HANDOFF\.md (?:digest )?\(fence [0-9a-f]+\) ---$/gm;
for (const [format, content] of [
  ['digest', bloated().replace('## Goal\n\n', `## Goal\n\n${MARK} `)],
  ['legacy', `# HANDOFF\n\n${MARK} ` + LONG_PROSE],
]) {
  test(`${format}: the fence closes, the note shows and the body stays inside at any ceiling`, () => {
    const dir = repoWith(content);
    const shapes = new Set();
    for (let ceiling = 100; ceiling <= 900; ceiling += 25) {
      const context = inject(dir, { HANDOFF_MAX_INJECT_CHARS: String(ceiling) });
      const at = `at ${ceiling}`;
      assert.ok(context.length <= ceiling, `injected ${context.length} chars ${at}`);
      assert.match(context, /truncated at the injection ceiling/, `no truncation note ${at}`);
      const opens = context.match(OPEN_RE) || [];
      const closes = context.match(CLOSE_RE) || [];
      assert.strictEqual(opens.length, closes.length, `fence lines unpaired ${at}: ${opens.length} open, ${closes.length} close`);
      assert.ok(opens.length <= 1, `fence repeated ${at}`);
      if (opens.length) {
        const from = context.indexOf(opens[0]);
        const to = context.indexOf(closes[0]);
        assert.ok(from < to, `closer before opener ${at}`);
        assert.ok(!context.slice(0, from).includes(MARK) && !context.slice(to).includes(MARK), `body marker outside the fence ${at}`);
        shapes.add('fenced');
      } else {
        assert.ok(!context.includes(MARK), `body marker with no fence ${at}`);
        shapes.add('unfenced');
      }
    }
    assert.deepStrictEqual([...shapes].sort(), ['fenced', 'unfenced'], `sweep did not reach every shape: ${[...shapes]}`);
  });
}

process.exit(failures === 0 ? 0 : 1);
