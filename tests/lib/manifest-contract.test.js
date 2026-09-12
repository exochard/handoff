#!/usr/bin/env node
'use strict';

/**
 * Guardrail against the exact failure class hit live in a prior session: a
 * hooks.json command pointing at a script path that doesn't exist, or a
 * plugin.json commands directory with a command file missing a
 * description. Claude Code resolves these paths at plugin-load time — a
 * typo here is invisible until a live session tries to run the hook/command
 * and silently fails or falls back to a stale version. This test catches it
 * mechanically instead of relying on live-session discovery.
 */

const assert = require('assert');
const fs = require('fs');
const path = require('path');

const ROOT = path.join(__dirname, '..', '..');
const HOOKS_JSON_PATH = path.join(ROOT, 'hooks', 'hooks.json');
const PLUGIN_JSON_PATH = path.join(ROOT, '.claude-plugin', 'plugin.json');
const MARKETPLACE_JSON_PATH = path.join(ROOT, '.claude-plugin', 'marketplace.json');

let passed = 0;
let failed = 0;

function test(name, fn) {
  try {
    fn();
    console.log(`  ✓ ${name}`);
    passed += 1;
  } catch (err) {
    console.log(`  ✗ ${name}`);
    console.log(`      ${err && err.stack ? err.stack : err}`);
    failed += 1;
  }
}

// Extracts the script path from a command string like:
// node "${CLAUDE_PLUGIN_ROOT}/hooks/scripts/session-start.js"
function extractScriptPath(command) {
  const match = command.match(/\$\{CLAUDE_PLUGIN_ROOT\}\/([^"]+)/);
  return match ? match[1] : null;
}

function collectHookCommands(hooksJson) {
  const commands = [];
  const events = hooksJson.hooks || {};
  for (const eventName of Object.keys(events)) {
    for (const matcher of events[eventName]) {
      for (const hook of matcher.hooks || []) {
        commands.push({ eventName, command: hook.command });
      }
    }
  }
  return commands;
}

test('hooks/hooks.json exists and is valid JSON', () => {
  assert.ok(fs.existsSync(HOOKS_JSON_PATH), `expected ${HOOKS_JSON_PATH} to exist`);
  JSON.parse(fs.readFileSync(HOOKS_JSON_PATH, 'utf8'));
});

const hooksJson = JSON.parse(fs.readFileSync(HOOKS_JSON_PATH, 'utf8'));
const hookCommands = collectHookCommands(hooksJson);

test('hooks.json registers at least one hook', () => {
  assert.ok(hookCommands.length > 0, 'expected at least one hook to be registered');
});

// Regression guard (2026-09-12): hooks.json carried $schema plus per-entry
// "id"/"description" keys — Claude Code v2.1.268+ parses the file but warns
// "unknown keys ... ignored" for every one of them. The manifest must use
// only the keys the hook loader actually accepts.
test('hooks.json uses only loader-recognized keys', () => {
  assert.deepStrictEqual(Object.keys(hooksJson).sort(), ['hooks']);
  for (const [eventName, entries] of Object.entries(hooksJson.hooks)) {
    assert.ok(Array.isArray(entries), `${eventName} must map to an array`);
    for (const entry of entries) {
      for (const key of Object.keys(entry)) {
        assert.ok(['matcher', 'hooks'].includes(key),
          `${eventName} entry has unrecognized key "${key}" (loader warns and ignores it)`);
      }
      for (const hook of entry.hooks || []) {
        for (const key of Object.keys(hook)) {
          assert.ok(['type', 'command', 'timeout'].includes(key),
            `${eventName} hook has unrecognized key "${key}" (loader warns and ignores it)`);
        }
      }
    }
  }
});

for (const { eventName, command } of hookCommands) {
  test(`${eventName} hook: referenced script file exists on disk`, () => {
    const scriptPath = extractScriptPath(command);
    assert.ok(scriptPath, `could not extract a script path from command: ${command}`);
    const resolved = path.join(ROOT, scriptPath);
    assert.ok(fs.existsSync(resolved), `expected ${resolved} to exist (from command: ${command})`);
  });
}

test('.claude-plugin/plugin.json exists and is valid JSON', () => {
  assert.ok(fs.existsSync(PLUGIN_JSON_PATH), `expected ${PLUGIN_JSON_PATH} to exist`);
  JSON.parse(fs.readFileSync(PLUGIN_JSON_PATH, 'utf8'));
});

const pluginJson = JSON.parse(fs.readFileSync(PLUGIN_JSON_PATH, 'utf8'));

// Skills migrated from the legacy commands/ layout in 3.0.0 (Claude Code
// v2.1.268+ prefers skills/<name>/SKILL.md): the manifest field is
// "skills" (an array of directories), each directory holds one skill
// folder whose SKILL.md must carry name + description frontmatter.
if (Array.isArray(pluginJson.skills)) {
  for (const skillsDir of pluginJson.skills) {
    const resolvedDir = path.join(ROOT, skillsDir);

    test(`plugin.json skills entry "${skillsDir}": directory exists`, () => {
      assert.ok(fs.existsSync(resolvedDir), `expected ${resolvedDir} to exist`);
      assert.ok(fs.statSync(resolvedDir).isDirectory(), `expected ${resolvedDir} to be a directory`);
    });

    if (fs.existsSync(resolvedDir) && fs.statSync(resolvedDir).isDirectory()) {
      const skillFolders = fs.readdirSync(resolvedDir, { withFileTypes: true })
        .filter((e) => e.isDirectory())
        .map((e) => e.name);

      test(`plugin.json skills entry "${skillsDir}": contains at least one skill folder`, () => {
        assert.ok(skillFolders.length > 0, `expected at least one skill folder in ${resolvedDir}`);
      });

      for (const folder of skillFolders) {
        const skillFile = path.join(resolvedDir, folder, 'SKILL.md');

        test(`skill ${folder}: SKILL.md exists with name + description frontmatter`, () => {
          assert.ok(fs.existsSync(skillFile), `expected ${skillFile} to exist`);
          const content = fs.readFileSync(skillFile, 'utf8');
          assert.ok(content.startsWith('---\n'), `expected ${skillFile} to start with a frontmatter block`);
          const closingIndex = content.indexOf('\n---', 4);
          assert.ok(closingIndex > 0, `expected ${skillFile}'s frontmatter block to close with ---`);
          const frontmatter = content.slice(0, closingIndex);
          assert.ok(
            /^name:\s*\S/m.test(frontmatter),
            `expected ${skillFile}'s frontmatter to have a non-empty name field`
          );
          assert.ok(
            /^description:\s*\S/m.test(frontmatter),
            `expected ${skillFile}'s frontmatter to have a non-empty description field`
          );
        });
      }
    }
  }
}

// Regression guard: marketplace.json's handoff entry drifted out of sync with
// plugin.json/README.md after /kairos-start and its session-scope fields were
// removed — this catches that specific class of "manifest still describes a
// removed feature" drift going forward. (The plugin itself was renamed
// kairos -> handoff for family-wide naming coherence; this guard's target
// entry was renamed to match.)
test('.claude-plugin/marketplace.json exists and is valid JSON', () => {
  assert.ok(fs.existsSync(MARKETPLACE_JSON_PATH), `expected ${MARKETPLACE_JSON_PATH} to exist`);
  JSON.parse(fs.readFileSync(MARKETPLACE_JSON_PATH, 'utf8'));
});

const marketplaceJson = JSON.parse(fs.readFileSync(MARKETPLACE_JSON_PATH, 'utf8'));
const handoffEntry = (marketplaceJson.plugins || []).find((p) => p.name === 'handoff');

test('marketplace.json handoff entry exists', () => {
  assert.ok(handoffEntry, 'expected a "handoff" entry in marketplace.json plugins[]');
});

test('marketplace.json handoff entry does not reference removed session-scope/kairos-start features', () => {
  const serialized = JSON.stringify(handoffEntry);
  assert.ok(!/session-scope|session_scope|kairos-start/.test(serialized), `marketplace.json handoff entry still references a removed feature: ${serialized}`);
});

console.log(`\n${passed} passed, ${failed} failed`);
process.exit(failed > 0 ? 1 : 0);
