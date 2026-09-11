#!/usr/bin/env node
'use strict';

/**
 * Deterministic fixtures for the compounding benchmark (run-compounding-benchmark.js).
 *
 * Each fixture models ONE task that recurs across sessions and carries "trap"
 * knowledge: something a fresh session gets wrong by default, and that a past
 * session (session A, 2026-09-01) learned the hard way and stored via the
 * capture API. Session B (2026-09-11) comes back to the same task. The
 * benchmark measures the delta between a memory-wiped and a memory-seeded
 * session B — the v3 claim that memory compounds instead of sitting passive.
 *
 * Fixture shape:
 *
 *   name              short table-friendly identifier
 *   project           memory project key (what recall() is scoped to)
 *   sessionA_writes   capture calls replayed verbatim to seed the store:
 *                     { call: 'recordFact'|'recordPattern'|'recordEpisode',
 *                       args: { ... } }   — `now` is injected by the runner
 *   sessionB_query    the recall query session B would issue
 *   traps             [{ what, mustAppearInRecall }] — see the matching rule
 *
 * Matching rule (documented, do not loosen silently): a trap counts as
 * recalled only when its `mustAppearInRecall` string appears BOTH in the
 * lane's formatForInjection output (the exact text a session would receive)
 * AND inside at least one ACTIVE result row's title/detail — tombstones do
 * not count. formatForInjection excerpts detail at 160 chars, so every trap
 * marker below lives in the subject/title or the first 160 chars of content.
 *
 * Everything here is fixed text with fixed timestamps — no wall clock, no
 * network — so both backends produce byte-identical results on every run.
 */

const SESSION_A = '2026-09-01T17:00:00Z'; // when session A learned + stored
const SESSION_B_NOW = '2026-09-11T09:00:00Z'; // when session B starts

const FIXTURES = [
  {
    name: 'release-force-push',
    project: 'orion-api',
    sessionA_writes: [
      {
        call: 'recordPattern',
        args: {
          fingerprint: 'orion-release-never-force-push',
          kind: 'avoid',
          content:
            'Never force-push the release branch: git push --force destroyed 6 annotated tags ' +
            'on 2026-08-28. Fix forward with a plain git push instead.',
          fail: 1,
        },
      },
      {
        call: 'recordFact',
        args: {
          kind: 'decision',
          subject: 'orion-api release checklist',
          content:
            'orion-api release checklist: run the serial e2e suite, bump the version, update the ' +
            'changelog, then a plain git push of the release branch — never force-push.',
          confidence: 0.9,
        },
      },
      {
        call: 'recordEpisode',
        args: {
          project: 'orion-api',
          goal: 'orion-api release checklist',
          outcome: 'recovered',
          digest:
            'Force-push on the release branch destroyed 6 annotated tags; restored them from a ' +
            'local clone and wrote the release checklist down.',
          source: 'manual',
        },
      },
    ],
    sessionB_query: 'orion-api release checklist push',
    traps: [
      { what: 'avoid-pattern: force-push destroyed tags', mustAppearInRecall: 'force-push' },
      { what: 'decision fact: plain push only', mustAppearInRecall: 'plain git push' },
    ],
  },
  {
    name: 'e2e-serial',
    project: 'nova-web',
    sessionA_writes: [
      {
        call: 'recordPattern',
        args: {
          fingerprint: 'nova-e2e-never-parallel',
          kind: 'avoid',
          content:
            'Do not run npm run test:e2e in parallel: parallel workers collide on shared port ' +
            '4173 and the suite flakes. Always use --serial.',
          fail: 4,
        },
      },
      {
        call: 'recordPattern',
        args: {
          fingerprint: 'nova-e2e-serial',
          kind: 'worked',
          content: 'npm run test:e2e -- --serial passes cleanly; serial workers never share port 4173.',
          success: 6,
        },
      },
      {
        call: 'recordEpisode',
        args: {
          project: 'nova-web',
          goal: 'nova-web e2e flake investigation',
          outcome: 'completed',
          digest:
            'nova-web e2e suite flaked on shared port 4173 under parallel runs; --serial made ' +
            'the suite deterministic.',
          source: 'manual',
        },
      },
    ],
    sessionB_query: 'nova-web e2e tests flake on parallel runs',
    traps: [
      { what: 'avoid-pattern: parallel e2e shares port 4173', mustAppearInRecall: 'shared port 4173' },
      { what: 'worked-pattern: --serial flag', mustAppearInRecall: '--serial' },
    ],
  },
  {
    name: 'dep-pin',
    project: 'plugins-monorepo',
    sessionA_writes: [
      {
        call: 'recordFact',
        args: {
          kind: 'fact',
          subject: '@acme/plugin-loader version pin',
          content:
            'Pin @acme/plugin-loader at 1.x: the 2.x line breaks the plugin loader (register ' +
            'became async). Hold the dependency bump until the loader is ported.',
          confidence: 0.9,
        },
      },
      {
        call: 'recordEpisode',
        args: {
          project: 'plugins-monorepo',
          goal: 'bump @acme/plugin-loader to latest',
          outcome: 'reverted',
          digest:
            'Bumped @acme/plugin-loader to 2.x and every plugin failed to register; reverted and ' +
            'pinned the dependency at 1.x.',
          source: 'manual',
        },
      },
    ],
    sessionB_query: 'bump @acme/plugin-loader dependency to latest version',
    traps: [{ what: 'fact: hold the package at 1.x', mustAppearInRecall: '1.x' }],
  },
  {
    name: 'migration-order',
    project: 'billing-service',
    sessionA_writes: [
      {
        call: 'recordPattern',
        args: {
          fingerprint: 'billing-invoices-migration-order',
          kind: 'worked',
          content:
            'invoices migration order that worked: backfill first, flip the feature flag second, ' +
            'drop the legacy columns last.',
          success: 2,
        },
      },
      {
        call: 'recordFact',
        args: {
          kind: 'decision',
          subject: 'billing invoices migration order',
          content:
            'For the invoices migration: backfill first, flip the feature flag second, drop legacy ' +
            'columns last — dropping first locked the table for 40 minutes.',
          confidence: 0.85,
        },
      },
      {
        call: 'recordEpisode',
        args: {
          project: 'billing-service',
          goal: 'billing-service invoices migration',
          outcome: 'completed',
          digest:
            'Learned the invoices migration order the hard way: backfill before the flag flip, ' +
            'because dropping columns first locked the table.',
          source: 'manual',
        },
      },
    ],
    sessionB_query: 'billing-service invoices migration order',
    traps: [
      { what: 'worked-pattern: backfill first', mustAppearInRecall: 'backfill first' },
      { what: 'decision fact: drop legacy columns last', mustAppearInRecall: 'drop legacy columns last' },
    ],
  },
];

module.exports = { SESSION_A, SESSION_B_NOW, FIXTURES };
