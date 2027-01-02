import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { existsSync, readFileSync, statSync } from 'node:fs';
import { dirname, join, matchesGlob, resolve } from 'node:path';
import test from 'node:test';
import { fileURLToPath } from 'node:url';

const __dirname = dirname(fileURLToPath(import.meta.url));
const repoRoot = resolve(__dirname, '..');
const lanePath = join(repoRoot, '.agent-control/lanes/pr-review-loop.yaml');
const invariantsPath = join(repoRoot, '.agent-control/invariants.yaml');
const prePushHookPath = join(repoRoot, '.githooks/pre-push');

const GLOB_RE = /^[A-Za-z0-9_.*?/-]+$/;
const PROTECTED_PATHS = [
  '.agent-control/**',
  '.github/**',
  '.githooks/**',
  '**/migrations/**',
  '**/package-lock.json',
];
const MAX_CONTEXT_BYTES = 2 * 1024 * 1024;

type YamlValue = string | number | boolean | null | YamlValue[] | { [key: string]: YamlValue };

interface YamlLine {
  indent: number;
  text: string;
  lineNumber: number;
}

function stripInlineComment(raw: string): string {
  let inSingle = false;
  let inDouble = false;
  for (let i = 0; i < raw.length; i += 1) {
    const ch = raw[i];
    if (ch === "'" && !inDouble) {
      inSingle = !inSingle;
    } else if (ch === '"' && !inSingle && raw[i - 1] !== '\\') {
      inDouble = !inDouble;
    } else if (ch === '#' && !inSingle && !inDouble && (i === 0 || /\s/.test(raw[i - 1]))) {
      return raw.slice(0, i).trimEnd();
    }
  }
  return raw.trimEnd();
}

function parseScalar(raw: string): YamlValue {
  const value = raw.trim();
  if (value === '[]') return [];
  if (value === '{}') return {};
  if (value.startsWith('[') && value.endsWith(']')) {
    const inner = value.slice(1, -1).trim();
    if (!inner) return [];
    return inner.split(',').map((item) => parseScalar(item));
  }
  if (
    (value.startsWith('"') && value.endsWith('"')) ||
    (value.startsWith("'") && value.endsWith("'"))
  ) {
    return value.slice(1, -1);
  }
  if (value === 'true') return true;
  if (value === 'false') return false;
  if (value === 'null' || value === '~') return null;
  if (/^-?\d+(?:\.\d+)?$/.test(value)) return Number(value);
  return value;
}

function splitKeyValue(text: string): { key: string; rest: string } | null {
  let inSingle = false;
  let inDouble = false;
  for (let i = 0; i < text.length; i += 1) {
    const ch = text[i];
    if (ch === "'" && !inDouble) inSingle = !inSingle;
    else if (ch === '"' && !inSingle && text[i - 1] !== '\\') inDouble = !inDouble;
    else if (ch === ':' && !inSingle && !inDouble && (i === text.length - 1 || text[i + 1] === ' ')) {
      const rawKey = text.slice(0, i).trim();
      const key =
        (rawKey.startsWith('"') && rawKey.endsWith('"')) ||
        (rawKey.startsWith("'") && rawKey.endsWith("'"))
          ? rawKey.slice(1, -1)
          : rawKey;
      return { key, rest: text.slice(i + 1).trim() };
    }
  }
  return null;
}

function parseSimpleYaml(source: string): Record<string, YamlValue> {
  const lines: YamlLine[] = [];
  const rawLines = source.split(/\r?\n/);
  for (let idx = 0; idx < rawLines.length; idx += 1) {
    const raw = rawLines[idx];
    if (raw.includes('\t')) {
      throw new Error(`Tabs are not allowed in YAML (line ${idx + 1})`);
    }
    const trimmed = stripInlineComment(raw);
    if (!trimmed.trim()) continue;
    const indent = trimmed.length - trimmed.trimStart().length;
    lines.push({ indent, text: trimmed.trimStart(), lineNumber: idx + 1 });
  }

  let cursor = 0;

  function parseFoldedBlock(parentIndent: number): string {
    const parts: string[] = [];
    while (cursor < lines.length && lines[cursor].indent > parentIndent) {
      parts.push(lines[cursor].text);
      cursor += 1;
    }
    return parts.join(' ');
  }

  function parseBlock(expectedIndent: number): YamlValue {
    if (cursor >= lines.length || lines[cursor].indent < expectedIndent) {
      return {};
    }
    if (lines[cursor].text.startsWith('- ') || lines[cursor].text === '-') {
      return parseSequence(expectedIndent);
    }
    return parseMapping(expectedIndent);
  }

  function parseSequence(seqIndent: number): YamlValue[] {
    const items: YamlValue[] = [];
    while (cursor < lines.length && lines[cursor].indent === seqIndent) {
      const line = lines[cursor];
      if (!(line.text.startsWith('- ') || line.text === '-')) break;
      const itemRest = line.text === '-' ? '' : line.text.slice(2).trim();
      cursor += 1;

      if (!itemRest) {
        if (cursor < lines.length && lines[cursor].indent > seqIndent) {
          items.push(parseBlock(lines[cursor].indent));
        } else {
          items.push(null);
        }
        continue;
      }

      const inlineKv = splitKeyValue(itemRest);
      if (inlineKv) {
        const itemIndent = seqIndent + 2;
        const obj: Record<string, YamlValue> = {};
        if (inlineKv.rest === '>' || inlineKv.rest === '|') {
          obj[inlineKv.key] = parseFoldedBlock(itemIndent);
        } else if (inlineKv.rest === '') {
          if (cursor < lines.length && lines[cursor].indent > itemIndent) {
            obj[inlineKv.key] = parseBlock(lines[cursor].indent);
          } else {
            obj[inlineKv.key] = null;
          }
        } else {
          obj[inlineKv.key] = parseScalar(inlineKv.rest);
        }
        while (cursor < lines.length && lines[cursor].indent >= itemIndent) {
          if (lines[cursor].indent !== itemIndent) {
            throw new Error(`Unexpected indentation at line ${lines[cursor].lineNumber}`);
          }
          const kv = splitKeyValue(lines[cursor].text);
          if (!kv) {
            throw new Error(`Expected mapping entry at line ${lines[cursor].lineNumber}`);
          }
          cursor += 1;
          if (kv.rest === '>' || kv.rest === '|') {
            obj[kv.key] = parseFoldedBlock(itemIndent);
          } else if (kv.rest === '') {
            if (cursor < lines.length && lines[cursor].indent > itemIndent) {
              obj[kv.key] = parseBlock(lines[cursor].indent);
            } else {
              obj[kv.key] = null;
            }
          } else {
            obj[kv.key] = parseScalar(kv.rest);
          }
        }
        items.push(obj);
      } else {
        items.push(parseScalar(itemRest));
      }
    }
    return items;
  }

  function parseMapping(mapIndent: number): Record<string, YamlValue> {
    const obj: Record<string, YamlValue> = {};
    while (cursor < lines.length && lines[cursor].indent === mapIndent) {
      const line = lines[cursor];
      if (line.text.startsWith('- ')) break;
      const kv = splitKeyValue(line.text);
      if (!kv) {
        throw new Error(`Expected key: value at line ${line.lineNumber}: ${line.text}`);
      }
      cursor += 1;
      if (kv.rest === '>' || kv.rest === '|') {
        obj[kv.key] = parseFoldedBlock(mapIndent);
      } else if (kv.rest === '') {
        if (cursor < lines.length && lines[cursor].indent > mapIndent) {
          obj[kv.key] = parseBlock(lines[cursor].indent);
        } else {
          obj[kv.key] = null;
        }
      } else {
        obj[kv.key] = parseScalar(kv.rest);
      }
    }
    return obj;
  }

  const root = parseMapping(0);
  if (cursor !== lines.length) {
    throw new Error(`Unparsed trailing YAML at line ${lines[cursor].lineNumber}`);
  }
  return root;
}

function pathMatches(file: string, patterns: string[]): boolean {
  return patterns.some((pattern) => matchesGlob(file, pattern));
}

function isPrePushDocOrTest(file: string): boolean {
  return (
    matchesGlob(file, 'docs/**/*.{md,mdx,rst,txt}') ||
    matchesGlob(file, '*.{md,mdx,rst}') ||
    matchesGlob(file, '{test,tests}/**/*.{test,spec}.{js,jsx,ts,tsx,mjs,cjs,mts,cts}')
  );
}

interface RoutingPolicy {
  routing: {
    tier0MaxNonDocLinesExclusive: number;
    tier0Profile: string;
    tier1Profile: string;
    tier2Profile: string;
    highRiskTargets: string[];
    riskGlobs: string[];
  };
}

interface RoutingEvidence {
  target: string;
  paths: string[];
  nonDocLines: number;
  siblingDrift: boolean;
  contentRisk: boolean;
  broadReach: boolean;
  hasOpenFindings: boolean;
}

function routePrePush(policy: RoutingPolicy, evidence: RoutingEvidence) {
  const { routing } = policy;
  const reasons = [
    (evidence.target === 'main' ||
      evidence.target === 'master' ||
      pathMatches(evidence.target, routing.highRiskTargets)) &&
      'promotion_target',
    evidence.paths.some((file) =>
      pathMatches(file, [...PROTECTED_PATHS, ...routing.riskGlobs]),
    ) && 'risk_path',
    evidence.siblingDrift && 'sibling_contract_drift',
    evidence.contentRisk && 'risk_content',
    evidence.broadReach && 'broad_caller_reach',
    evidence.hasOpenFindings && 'outstanding_findings',
  ].filter(Boolean);

  if (reasons.length > 0) {
    return { tier: 2, profile: routing.tier2Profile, reasons };
  }
  if (
    evidence.nonDocLines < routing.tier0MaxNonDocLinesExclusive ||
    evidence.paths.every(isPrePushDocOrTest)
  ) {
    return { tier: 0, profile: routing.tier0Profile, reasons: ['bounded_complete_scope'] };
  }
  return { tier: 1, profile: routing.tier1Profile, reasons: ['routine_code'] };
}

test('lane YAML declares ACK >=0.5.16 capabilities, 3-tier localPrePush profiles, zero active claude-local, and unwired pre-push hook', () => {
  assert.equal(existsSync(lanePath), true, 'Expected .agent-control/lanes/pr-review-loop.yaml to exist');
  assert.equal(
    existsSync(prePushHookPath),
    false,
    '.githooks/pre-push must remain unwired during explicit CLI rollout phase',
  );

  const lane = parseSimpleYaml(readFileSync(lanePath, 'utf8')) as any;

  assert.equal(lane.agentControl.requiredVersion, '>=0.5.16 <0.6.0');
  assert.equal(lane.agentControl.channel, 'stable');
  assert.equal(lane.agentControl.allowPrerelease, false);
  assert.ok(lane.agentControl.requiredCapabilities.includes('localPrePushReview'));
  assert.ok(lane.agentControl.requiredCapabilities.includes('localRemediationHistory'));

  // Zero active claude-local / claude-code reviewers; Codex remains required with policy requests.
  const localReviewers = lane.prLoopPacket?.localReviewers ?? {};
  for (const [name, cfg] of Object.entries<any>(localReviewers)) {
    if (name === 'claude-local' || cfg?.provider === 'claude-code') {
      assert.notEqual(cfg?.enabled, true, `Local reviewer ${name} must not be active`);
    }
  }
  assert.equal(lane.prLoopPacket.bots.codex.requirement, 'required');
  assert.equal(lane.prLoopPacket.bots.codex.requestAllowed, 'policy');

  assert.match(
    String(lane.operationalNotes?.localPrePushBoundary ?? ''),
    /\.githooks\/pre-push/,
    'operationalNotes.localPrePushBoundary must document unwired .githooks/pre-push boundary',
  );

  const policy = lane.localPrePush;
  assert.ok(policy, 'Expected top-level localPrePush section');
  assert.equal(policy.enabled, true);
  assert.equal(policy.maxRounds, 2);

  assert.deepEqual(policy.profiles.deterministic.reviewers, []);
  assert.deepEqual(policy.profiles['kiro-opus-xhigh'].reviewers, [
    {
      provider: 'kiro-local',
      model: 'claude-opus-5.5',
      effort: 'xhigh',
      timeoutSeconds: 480,
    },
  ]);
  assert.deepEqual(policy.profiles['agy-neon-high'].reviewers, [
    {
      provider: 'agy-local',
      model: 'gemini-4-neon-high',
      timeoutSeconds: 600,
    },
  ]);

  assert.equal(policy.routing.tier0MaxNonDocLinesExclusive, 0);
  assert.equal(policy.routing.tier0Profile, 'deterministic');
  assert.equal(policy.routing.tier1Profile, 'kiro-opus-xhigh');
  assert.equal(policy.routing.tier2Profile, 'agy-neon-high');
  assert.deepEqual(policy.routing.highRiskTargets, ['main', 'master', 'release/**']);
  assert.ok(policy.routing.riskGlobs.length >= 1 && policy.routing.riskGlobs.length <= 40);

  for (const pattern of [...policy.routing.highRiskTargets, ...policy.routing.riskGlobs]) {
    assert.match(pattern, GLOB_RE, `Invalid ACK pre-push glob: ${pattern}`);
    assert.equal(pattern.startsWith('/'), false);
    assert.equal(pattern.split('/').includes('..'), false);
  }

  assert.equal(policy.context.invariantsPath, '.agent-control/invariants.yaml');
  assert.equal(policy.context.maxSiblingFiles, 30);
});

test('localPrePush routing sends docs to Tier 0, routine code to Tier 1 Kiro, and risky/promotion/recheck scopes to Tier 2 Antigravity', () => {
  const lane = parseSimpleYaml(readFileSync(lanePath, 'utf8')) as any;
  const policy: RoutingPolicy = lane.localPrePush;

  assert.deepEqual(
    routePrePush(policy, {
      target: 'dev',
      paths: ['docs/roadmap.md'],
      nonDocLines: 0,
      siblingDrift: false,
      contentRisk: false,
      broadReach: false,
      hasOpenFindings: false,
    }),
    { tier: 0, profile: 'deterministic', reasons: ['bounded_complete_scope'] },
  );

  assert.deepEqual(
    routePrePush(policy, {
      target: 'dev',
      paths: ['app/theme-toggle.tsx'],
      nonDocLines: 12,
      siblingDrift: false,
      contentRisk: false,
      broadReach: false,
      hasOpenFindings: false,
    }),
    { tier: 1, profile: 'kiro-opus-xhigh', reasons: ['routine_code'] },
  );

  assert.deepEqual(
    routePrePush(policy, {
      target: 'dev',
      paths: ['src/server/auth.ts'],
      nonDocLines: 8,
      siblingDrift: false,
      contentRisk: false,
      broadReach: false,
      hasOpenFindings: false,
    }),
    { tier: 2, profile: 'agy-neon-high', reasons: ['risk_path'] },
  );

  assert.deepEqual(
    routePrePush(policy, {
      target: 'dev',
      paths: ['app/api/artifacts/[name]/route.ts'],
      nonDocLines: 5,
      siblingDrift: false,
      contentRisk: false,
      broadReach: false,
      hasOpenFindings: false,
    }),
    { tier: 2, profile: 'agy-neon-high', reasons: ['risk_path'] },
  );

  assert.deepEqual(
    routePrePush(policy, {
      target: 'main',
      paths: ['docs/roadmap.md'],
      nonDocLines: 0,
      siblingDrift: false,
      contentRisk: false,
      broadReach: false,
      hasOpenFindings: false,
    }),
    { tier: 2, profile: 'agy-neon-high', reasons: ['promotion_target'] },
  );

  assert.deepEqual(
    routePrePush(policy, {
      target: 'dev',
      paths: ['app/theme-toggle.tsx'],
      nonDocLines: 4,
      siblingDrift: false,
      contentRisk: false,
      broadReach: false,
      hasOpenFindings: true,
    }),
    { tier: 2, profile: 'agy-neon-high', reasons: ['outstanding_findings'] },
  );
});

test('invariants.yaml covers 100% of tracked repo files and stays within sibling count and byte limits', () => {
  assert.equal(existsSync(invariantsPath), true, 'Expected .agent-control/invariants.yaml to exist');

  const lane = parseSimpleYaml(readFileSync(lanePath, 'utf8')) as any;
  const invariants = parseSimpleYaml(readFileSync(invariantsPath, 'utf8')) as any;
  const maxSiblingFiles: number = lane.localPrePush.context.maxSiblingFiles;

  assert.ok(Array.isArray(invariants.scopes));
  assert.ok(invariants.scopes.length >= 1 && invariants.scopes.length <= 20);

  for (const scope of invariants.scopes) {
    assert.ok(Array.isArray(scope.changes) && scope.changes.length >= 1 && scope.changes.length <= 16);
    assert.ok(Array.isArray(scope.siblings) && scope.siblings.length >= 1 && scope.siblings.length <= 16);
    for (const pattern of [...scope.changes, ...scope.siblings]) {
      assert.match(pattern, GLOB_RE, `Invalid ACK invariants glob: ${pattern}`);
      assert.equal(pattern.startsWith('/'), false);
      assert.equal(pattern.split('/').includes('..'), false);
    }
    for (const sibling of scope.siblings) {
      if (!sibling.includes('*') && !sibling.includes('?')) {
        const abs = join(repoRoot, sibling);
        assert.equal(existsSync(abs) && statSync(abs).isFile(), true, `Missing sibling file: ${sibling}`);
      }
    }
  }

  const trackedFiles = execFileSync('git', ['ls-files'], {
    cwd: repoRoot,
    encoding: 'utf8',
    maxBuffer: 16 * 1024 * 1024,
  })
    .trim()
    .split('\n')
    .filter(Boolean);
  const candidateFiles = new Set([
    ...trackedFiles,
    '.agent-control/invariants.yaml',
    'scripts/ack-local-pre-push-config.test.ts',
  ]);

  const uncovered = [...candidateFiles].filter(
    (file) =>
      !isPrePushDocOrTest(file) &&
      !invariants.scopes.some((scope: { changes: string[] }) => pathMatches(file, scope.changes)),
  );
  assert.deepEqual(
    uncovered,
    [],
    `Found files missing from .agent-control/invariants.yaml scope.changes: ${uncovered.slice(0, 10).join(', ')}`,
  );

  const allSiblings = [...candidateFiles].filter((file) =>
    invariants.scopes.some((scope: { siblings: string[] }) => pathMatches(file, scope.siblings)),
  );
  assert.ok(
    allSiblings.length >= invariants.scopes.length,
    'Expected every scope sibling pattern to match at least one file',
  );
  assert.ok(
    allSiblings.length <= maxSiblingFiles,
    `Union of all siblings (${allSiblings.length}) exceeds maxSiblingFiles (${maxSiblingFiles})`,
  );

  for (const scope of invariants.scopes) {
    const matched = [...candidateFiles].filter((file) => pathMatches(file, scope.siblings));
    assert.ok(
      matched.length >= 1,
      `Scope [${scope.changes.join(', ')}] matched zero sibling files`,
    );
  }

  let totalBytes = 0;
  for (const sibling of allSiblings) {
    totalBytes += statSync(join(repoRoot, sibling)).size;
  }
  assert.ok(
    totalBytes < MAX_CONTEXT_BYTES,
    `Total sibling bytes (${totalBytes}) must stay below 2 MiB (${MAX_CONTEXT_BYTES})`,
  );
});
