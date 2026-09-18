#!/usr/bin/env node
'use strict';
/**
 * UserPromptSubmit hook: the prompt router. All logic is in
 * memory/prompt-router.js so the Codex adapter and the pi extension run the
 * same code; this file is stdin in, stdout out. Never throws across the
 * hook boundary: a router that fails must not cost the prompt.
 */
try {
  require('../../memory/prompt-router.js').runHook();
} catch {
  /* silence is the failure mode */
}
