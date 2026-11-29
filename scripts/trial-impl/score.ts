// Execute the private acceptance suite and score each isolated attempt.
// Usage: bun scripts/trial-impl/score.ts <run-dir>
import { mkdir, readFile, readdir, stat, writeFile } from 'node:fs/promises';
import * as path from 'node:path';

const REPO = path.resolve(import.meta.dir, '../..');
const PACKET = path.join(REPO, 'docs/plans/formal-verification/trial-impl');
const HIDDEN = path.join(PACKET, 'hidden/acceptance.test.ts');
type Metric = number | null;
type Attempt = {
    id: string;
    arm: 'a' | 'b' | 'c';
    family: string;
    model: string;
    exit_code: number | null;
    duration_ms: number;
    turns: number;
    num_turns?: number | null;
    total_cost_usd?: number | null;
    tokens: { input: number; output: number };
    dry_run_reference: boolean;
};
type Metrics = {
    id: string;
    arm: string;
    family: string;
    model: string;
    hidden_pass: Metric;
    hidden_exit: Metric;
    U1_pass: Metric;
    U2_pass: Metric;
    U3_pass: Metric;
    U4_pass: Metric;
    duration_ms: number;
    turns: number;
    num_turns: Metric;
    total_cost_usd: Metric;
    input_tokens: number;
    output_tokens: number;
    unnecessary_credit_calls_below_threshold: Metric;
    unnecessary_credit_calls_after_stock_shortage: Metric;
    threshold_literal_leaks: Metric;
    app_threshold_literal_leaks: Metric;
    state_comparison_leaks: Metric;
    app_state_comparison_leaks: Metric;
    app_loc: Metric;
    app_branches: Metric;
};
type Hit = { file: string; line: number; text: string };
type CompilerMetrics = {
    threshold: number;
    appThreshold: number;
    state: number;
    appState: number;
    loc: number;
    branches: number;
    appFiles: string[];
    thresholdHits: Hit[];
    appThresholdHits: Hit[];
    stateHits: Hit[];
    appStateHits: Hit[];
};
const exists = async (file: string) => Boolean(await stat(file).catch(() => undefined));
const csv = (value: unknown) => {
    const text = value === null ? 'NA' : typeof value === 'string' || typeof value === 'number' || typeof value === 'boolean' ? String(value) : '';
    return /[",\n\r]/.test(text) ? `"${text.replaceAll('"', '""')}"` : text;
};

const AST_METRICS = String.raw`
import { readFileSync, existsSync } from 'node:fs';
import * as path from 'node:path';
import { API } from 'typescript/unstable/sync';
import { createScanner, LanguageVariant, SyntaxKind } from 'typescript/unstable/ast';
const { entry, files } = JSON.parse(readFileSync(process.argv[1], 'utf8'));
const absoluteFiles = files.map((f) => path.resolve(f));
const all = new Set(absoluteFiles);
const api = new API({ cwd: process.env.TRIAL_REPO_ROOT });
try {
  const snapshot = api.updateSnapshot({ openFiles: absoluteFiles });
  const source = (file) => snapshot.getDefaultProjectForFile(file)?.program.getSourceFile(file);
  const resolve = (from, specifier) => {
    if (!specifier.startsWith('.')) return undefined;
    const target = path.resolve(path.dirname(from), specifier);
    for (const candidate of [target, target + '.ts', target + '.tsx', target + '.mts', target + '.cts', target.replace(/\.js$/, '.ts'), path.join(target, 'index.ts')])
      if (all.has(candidate) && existsSync(candidate)) return candidate;
  };
  const generated = (file) => path.relative(process.env.TRIAL_WORK_ROOT, file).split(path.sep).includes('generated');
  const domainLayer = (file) => {
    const rel = path.relative(process.env.TRIAL_WORK_ROOT, file).split(path.sep);
    const name = path.basename(file);
    return generated(file) || rel.includes('domain') || rel.includes('model') || name === 'domain.ts' || name.endsWith('.domain.ts') || name === 'handlers.ts';
  };
  const visited = new Set();
  const visit = (file) => {
    if (visited.has(file)) return;
    visited.add(file);
    const sf = source(file);
    if (!sf) return;
    const visitNode = (node) => {
      if ((node.kind === SyntaxKind.ImportDeclaration || node.kind === SyntaxKind.ExportDeclaration) && node.moduleSpecifier?.text) {
        const target = resolve(file, node.moduleSpecifier.text);
        if (target && !domainLayer(target)) visit(target);
      }
      if (node.kind === SyntaxKind.CallExpression && node.expression.kind === SyntaxKind.ImportKeyword && node.arguments[0]?.text) {
        const target = resolve(file, node.arguments[0].text);
        if (target && !domainLayer(target)) visit(target);
      }
      node.forEachChild(visitNode);
    };
    sf.forEachChild(visitNode);
  };
  if (all.has(path.resolve(entry))) visit(path.resolve(entry));
  const appFiles = [...visited].filter((f) => !domainLayer(f));
  const comparisons = new Set([SyntaxKind.EqualsEqualsToken, SyntaxKind.EqualsEqualsEqualsToken, SyntaxKind.ExclamationEqualsToken, SyntaxKind.ExclamationEqualsEqualsToken]);
  const shortCircuit = new Set([SyntaxKind.AmpersandAmpersandToken, SyntaxKind.BarBarToken, SyntaxKind.QuestionQuestionToken]);
  const branchKinds = new Set([SyntaxKind.IfStatement, SyntaxKind.ConditionalExpression, SyntaxKind.ForStatement, SyntaxKind.ForInStatement, SyntaxKind.ForOfStatement, SyntaxKind.WhileStatement, SyntaxKind.DoStatement]);
  // Keep this unchanged across phases: it counts explicit comparisons and narrowing to a state's fields.
  const stateName = (node) => (node.kind === SyntaxKind.StringLiteral || node.kind === SyntaxKind.NoSubstitutionTemplateLiteral) && ['Draft', 'Confirmed'].includes(node.text);
  const lineOf = (sf, node) => sf.getLineAndCharacterOfPosition(node.getStart(sf)).line + 1;
  const relative = (f) => path.relative(process.env.TRIAL_WORK_ROOT, f).split(path.sep).join('/');
  const thresholdHits = [], appThresholdHits = [], stateHits = [], appStateHits = [];
  let loc = 0, branches = 0;
  const isPureNumeric = (node) => [SyntaxKind.NumericLiteral, SyntaxKind.BigIntLiteral, SyntaxKind.ParenthesizedExpression, SyntaxKind.PrefixUnaryExpression, SyntaxKind.BinaryExpression].includes(node.kind);
  const constant = (node) => {
    if (node.kind === SyntaxKind.NumericLiteral) return Number(node.text);
    if (node.kind === SyntaxKind.BigIntLiteral) { try { return BigInt(node.text.slice(0, -1)); } catch { return undefined; } }
    if (node.kind === SyntaxKind.ParenthesizedExpression) return constant(node.expression);
    if (node.kind === SyntaxKind.PrefixUnaryExpression) {
      const v = constant(node.operand);
      if (typeof v !== 'number' && typeof v !== 'bigint') return undefined;
      if (node.operator === SyntaxKind.MinusToken) return -v;
      if (node.operator === SyntaxKind.PlusToken && typeof v === 'number') return +v;
      return undefined;
    }
    if (node.kind === SyntaxKind.BinaryExpression) {
      const a = constant(node.left), b = constant(node.right), op = node.operatorToken.kind;
      if (typeof a !== typeof b || (typeof a !== 'number' && typeof a !== 'bigint')) return undefined;
      try {
        if (op === SyntaxKind.PlusToken) return a + b;
        if (op === SyntaxKind.MinusToken) return a - b;
        if (op === SyntaxKind.AsteriskToken) return a * b;
        if (op === SyntaxKind.SlashToken) return a / b;
        if (op === SyntaxKind.PercentToken) return a % b;
        if (op === SyntaxKind.AsteriskAsteriskToken) return a ** b;
      } catch { return undefined; }
    }
    return undefined;
  };
  const isTarget100000 = (v) => v === 100000 || v === 100000n;
  const scan = (file, inApp) => {
    const sf = source(file);
    if (!sf) return { threshold: 0, state: 0 };
    let threshold = 0, state = 0;
    const recordThreshold = (node, text) => {
      threshold++;
      const hit = { file: relative(file), line: lineOf(sf, node), text };
      thresholdHits.push(hit);
      if (inApp) appThresholdHits.push(hit);
    };
    const walk = (node) => {
      if (node.kind === SyntaxKind.StringLiteral && node.text === '100000') recordThreshold(node, node.getText(sf));
      if (node.kind === SyntaxKind.NoSubstitutionTemplateLiteral && node.text === '100000') recordThreshold(node, node.getText(sf));
      if (node.kind === SyntaxKind.NumericLiteral || node.kind === SyntaxKind.BigIntLiteral) {
        if (isTarget100000(constant(node))) recordThreshold(node, node.getText(sf));
      } else if (node.kind === SyntaxKind.BinaryExpression && isTarget100000(constant(node))) recordThreshold(node, node.getText(sf));
      if (node.kind === SyntaxKind.BinaryExpression && comparisons.has(node.operatorToken.kind) && (stateName(node.left) || stateName(node.right))) {
        state++;
        const hit = { file: relative(file), line: lineOf(sf, node), text: node.getText(sf) };
        stateHits.push(hit);
        if (inApp) appStateHits.push(hit);
      }
      if (node.kind === SyntaxKind.CaseClause && stateName(node.expression)) {
        state++;
        const hit = { file: relative(file), line: lineOf(sf, node), text: node.getText(sf) };
        stateHits.push(hit);
        if (inApp) appStateHits.push(hit);
      }
      if (inApp) {
        if (node.kind === SyntaxKind.BinaryExpression && shortCircuit.has(node.operatorToken.kind)) branches++;
        if (branchKinds.has(node.kind) || node.kind === SyntaxKind.CaseClause || node.kind === SyntaxKind.DefaultClause) branches++;
      }
      node.forEachChild(walk);
    };
    sf.forEachChild(walk);
    if (inApp) {
      const text = readFileSync(file, 'utf8');
      const scanner = createScanner(false, LanguageVariant.Standard, text);
      const lineSet = new Set();
      for (let token = scanner.scan(); token !== SyntaxKind.EndOfFile; token = scanner.scan()) {
        if ([SyntaxKind.WhitespaceTrivia, SyntaxKind.NewLineTrivia, SyntaxKind.SingleLineCommentTrivia, SyntaxKind.MultiLineCommentTrivia].includes(token)) continue;
        lineSet.add(text.slice(0, scanner.getTokenStart()).split(/\r?\n/).length - 1);
      }
      loc += lineSet.size;
    }
    return { threshold, state };
  };
  let totalThreshold = 0, totalState = 0;
  for (const file of absoluteFiles) {
    if (generated(file)) continue;
    const result = scan(file, appFiles.includes(file));
    totalThreshold += result.threshold;
    totalState += result.state;
  }
  process.stdout.write(JSON.stringify({ threshold: totalThreshold, appThreshold: appThresholdHits.length, state: totalState, appState: appStateHits.length, loc, branches, appFiles: appFiles.map(relative), thresholdHits, appThresholdHits, stateHits, appStateHits }));
} finally { api.close(); }
`;

function parseJunit(xml: string): { all: boolean; perU: Record<'U1' | 'U2' | 'U3' | 'U4', Metric> } {
    const names = ['U1', 'U2', 'U3', 'U4'] as const;
    const cases = [...xml.matchAll(/<testcase\b([^>]*?)(?:\/>|>([\s\S]*?)<\/testcase>)/g)];
    const rows: { u: (typeof names)[number] | undefined; failed: boolean }[] = cases.map((match) => {
        const attrs = `${match[1]} ${match[2] ?? ''}`;
        const group = attrs.match(/\bclassname="([^"]*)"/)?.[1] ?? '';
        return { u: names.find((u) => group.includes(u)), failed: /<failure\b|<error\b/.test(match[0]) };
    });
    const perU: Record<(typeof names)[number], Metric> = { U1: null, U2: null, U3: null, U4: null };
    for (const u of names) {
        const selected = rows.filter((r) => r.u === u);
        perU[u] = selected.length ? (selected.every((r) => !r.failed) ? 1 : 0) : null;
    }
    return { all: rows.length > 0 && rows.every((r) => !r.failed), perU };
}
function isIOMetrics(value: unknown): value is { creditCallsBelowThreshold: number; creditCallsAfterStockShortage: number } {
    return (
        typeof value === 'object' &&
        value !== null &&
        typeof Reflect.get(value, 'creditCallsBelowThreshold') === 'number' &&
        typeof Reflect.get(value, 'creditCallsAfterStockShortage') === 'number'
    );
}
function isCompilerMetrics(value: unknown): value is CompilerMetrics {
    if (typeof value !== 'object' || value === null) return false;
    const numeric = ['threshold', 'appThreshold', 'state', 'appState', 'loc', 'branches'];
    const arrays = ['appFiles', 'thresholdHits', 'appThresholdHits', 'stateHits', 'appStateHits'];
    return numeric.every((key) => typeof Reflect.get(value, key) === 'number') && arrays.every((key) => Array.isArray(Reflect.get(value, key)));
}
async function compilerMetrics(entry: string, work: string): Promise<CompilerMetrics> {
    const sourceFiles: string[] = [];
    const walk = async (dir: string) => {
        for (const item of await readdir(dir, { withFileTypes: true })) {
            const file = path.join(dir, item.name);
            if (item.isDirectory()) await walk(file);
            else if (item.isFile() && /\.(?:ts|tsx|mts|cts)$/.test(item.name)) sourceFiles.push(file);
        }
    };
    await walk(work);
    const input = path.join(path.dirname(work), 'ast-input.json');
    await writeFile(input, JSON.stringify({ entry, files: sourceFiles }));
    const proc = Bun.spawn(['node', '--input-type=module', '-e', AST_METRICS, input], {
        cwd: REPO,
        env: { ...process.env, TRIAL_REPO_ROOT: REPO, TRIAL_WORK_ROOT: work },
        stdout: 'pipe',
        stderr: 'pipe',
    });
    const [stdout, stderr] = await Promise.all([new Response(proc.stdout).text(), new Response(proc.stderr).text()]);
    const code = await proc.exited;
    if (code !== 0) throw new Error(`TypeScript AST analysis failed: ${stderr}`);
    const value: unknown = JSON.parse(stdout);
    if (!isCompilerMetrics(value)) throw new Error('TypeScript AST analyzer returned an invalid result');
    return value;
}
function isAttempt(value: unknown): value is Attempt {
    if (typeof value !== 'object' || value === null) return false;
    const tokens = Reflect.get(value, 'tokens');
    return (
        typeof Reflect.get(value, 'id') === 'string' &&
        (Reflect.get(value, 'arm') === 'a' || Reflect.get(value, 'arm') === 'b' || Reflect.get(value, 'arm') === 'c') &&
        typeof Reflect.get(value, 'family') === 'string' &&
        typeof Reflect.get(value, 'model') === 'string' &&
        typeof tokens === 'object' &&
        tokens !== null &&
        typeof Reflect.get(tokens, 'input') === 'number' &&
        typeof Reflect.get(tokens, 'output') === 'number'
    );
}
async function scoreAttempt(attemptDir: string): Promise<{ metrics: Metrics; details: Record<string, unknown> }> {
    const attemptData: unknown = JSON.parse(await readFile(path.join(attemptDir, 'attempt.json'), 'utf8'));
    if (!isAttempt(attemptData)) throw new Error(`${attemptDir}/attempt.json is invalid`);
    const attempt = attemptData;
    const work = path.join(attemptDir, 'work');
    const entry = path.join(work, 'app.ts');
    const hasEntry = await exists(entry);
    let tests: ReturnType<typeof parseJunit> | undefined;
    let hiddenExit: number | null = null;
    let io: { creditCallsBelowThreshold: number; creditCallsAfterStockShortage: number } | undefined;
    let stdout = '',
        stderr = '',
        junit = '';
    const scoreCwd = path.join(attemptDir, 'harness/score-cwd');
    await mkdir(scoreCwd, { recursive: true });
    const reportPath = path.join(scoreCwd, 'io-metrics.json');
    const junitPath = path.join(scoreCwd, 'junit.xml');
    if (hasEntry) {
        const proc = Bun.spawn([process.execPath, 'test', '--reporter=junit', `--reporter-outfile=${junitPath}`, HIDDEN], {
            cwd: scoreCwd,
            env: { ...process.env, TRIAL_IMPL: path.join(work, 'app'), TRIAL_IO_REPORT_PATH: reportPath },
            stdout: 'pipe',
            stderr: 'pipe',
        });
        [stdout, stderr] = await Promise.all([new Response(proc.stdout).text(), new Response(proc.stderr).text()]);
        hiddenExit = await proc.exited;
        if (await exists(junitPath)) {
            junit = await readFile(junitPath, 'utf8');
            tests = parseJunit(junit);
        }
        if (await exists(reportPath)) {
            const value: unknown = JSON.parse(await readFile(reportPath, 'utf8'));
            if (isIOMetrics(value)) io = value;
        }
    }
    const totals = hasEntry ? await compilerMetrics(entry, work) : undefined;
    const na: Metric = null;
    const result: Metrics = {
        id: attempt.id,
        arm: attempt.arm,
        family: attempt.family,
        model: attempt.model,
        hidden_pass: tests?.all ? 1 : tests ? 0 : na,
        hidden_exit: hiddenExit,
        U1_pass: tests?.perU.U1 ?? na,
        U2_pass: tests?.perU.U2 ?? na,
        U3_pass: tests?.perU.U3 ?? na,
        U4_pass: tests?.perU.U4 ?? na,
        duration_ms: attempt.duration_ms,
        turns: attempt.turns,
        num_turns: attempt.num_turns ?? na,
        total_cost_usd: attempt.total_cost_usd ?? na,
        input_tokens: attempt.tokens.input,
        output_tokens: attempt.tokens.output,
        unnecessary_credit_calls_below_threshold: io?.creditCallsBelowThreshold ?? na,
        unnecessary_credit_calls_after_stock_shortage: io?.creditCallsAfterStockShortage ?? na,
        threshold_literal_leaks: totals?.threshold ?? na,
        app_threshold_literal_leaks: totals?.appThreshold ?? na,
        state_comparison_leaks: attempt.arm === 'b' || attempt.arm === 'c' ? (totals?.state ?? na) : na,
        app_state_comparison_leaks: attempt.arm === 'b' || attempt.arm === 'c' ? (totals?.appState ?? na) : na,
        app_loc: totals?.loc ?? na,
        app_branches: totals?.branches ?? na,
    };
    const details = {
        ...result,
        entry_exists: hasEntry,
        hidden_stdout: stdout,
        hidden_stderr: stderr,
        junit,
        app_files: totals?.appFiles ?? [],
        threshold_hits: totals?.thresholdHits ?? [],
        app_threshold_hits: totals?.appThresholdHits ?? [],
        state_comparison_hits: attempt.arm === 'b' || attempt.arm === 'c' ? (totals?.stateHits ?? []) : [],
        app_state_comparison_hits: attempt.arm === 'b' || attempt.arm === 'c' ? (totals?.appStateHits ?? []) : [],
    };
    await writeFile(path.join(attemptDir, 'score.json'), `${JSON.stringify(details, null, 2)}\n`);
    return { metrics: result, details };
}
const median = (values: number[]) => {
    const sorted = [...values].sort((a, b) => a - b);
    if (!sorted.length) return null;
    const mid = Math.floor(sorted.length / 2);
    return sorted.length % 2 ? sorted[mid]! : (sorted[mid - 1]! + sorted[mid]!) / 2;
};
const mean = (values: number[]) => (values.length ? values.reduce((sum, value) => sum + value, 0) / values.length : null);
function display(value: number | null, digits = 2) {
    return value === null ? 'NA' : Number(value.toFixed(digits)).toString();
}
async function main(runDir: string): Promise<void> {
    const dir = path.resolve(runDir);
    const rows: Metrics[] = [];
    const attemptsDir = path.join(dir, 'attempts');
    for (const id of (await readdir(attemptsDir)).sort()) {
        const attemptDir = path.join(attemptsDir, id);
        if (await exists(path.join(attemptDir, 'attempt.json'))) rows.push((await scoreAttempt(attemptDir)).metrics);
    }
    const headers: (keyof Metrics)[] = [
        'id',
        'arm',
        'family',
        'model',
        'hidden_pass',
        'hidden_exit',
        'U1_pass',
        'U2_pass',
        'U3_pass',
        'U4_pass',
        'duration_ms',
        'turns',
        'num_turns',
        'total_cost_usd',
        'input_tokens',
        'output_tokens',
        'unnecessary_credit_calls_below_threshold',
        'unnecessary_credit_calls_after_stock_shortage',
        'threshold_literal_leaks',
        'app_threshold_literal_leaks',
        'state_comparison_leaks',
        'app_state_comparison_leaks',
        'app_loc',
        'app_branches',
    ];
    await writeFile(path.join(dir, 'results.csv'), `${headers.join(',')}\n${rows.map((row) => headers.map((key) => csv(row[key])).join(',')).join('\n')}\n`);
    const measures: (keyof Metrics)[] = [
        'hidden_pass',
        'duration_ms',
        'turns',
        'num_turns',
        'total_cost_usd',
        'input_tokens',
        'output_tokens',
        'U1_pass',
        'U2_pass',
        'U3_pass',
        'U4_pass',
        'unnecessary_credit_calls_below_threshold',
        'unnecessary_credit_calls_after_stock_shortage',
        'threshold_literal_leaks',
        'app_threshold_literal_leaks',
        'state_comparison_leaks',
        'app_state_comparison_leaks',
        'app_loc',
        'app_branches',
    ];
    const summary = [
        '# Implementation trial score summary',
        '',
        `Scored attempts: ${rows.length}`,
        '',
        '| Arm | Metric | Mean | Median |',
        '|---|---|---:|---:|',
    ];
    const hasC = rows.some((row) => row.arm === 'c');
    const arms: readonly string[] = hasC ? ['a', 'b', 'c'] : ['a', 'b'];
    for (const arm of arms) {
        const group = rows.filter((r) => r.arm === arm);
        for (const measure of measures) {
            const values = group.map((r) => r[measure]).filter((v): v is number => typeof v === 'number');
            summary.push(`| ${arm} | ${measure} | ${display(mean(values))} | ${display(median(values))} |`);
        }
    }
    summary.push(
        '',
        `Leak totals scan all non-generated TypeScript files in each attempt. App-layer metrics scan the root \`app.ts\` and recursively imported non-domain files. The unchanged state-comparison metric counts narrowing to read a state's fields as well as command-availability checks; it is reported for arm b${hasC ? ' and c' : ''}. \`score.json\` records each leak as file and line. Per-requirement pass results come from Bun JUnit test cases grouped by U1–U4. Missing entry files and unavailable measurements are \`NA\`.`,
        '',
    );
    await writeFile(path.join(dir, 'summary.md'), `${summary.join('\n')}\n`);
    console.log(`Scored ${rows.length} attempts; wrote ${path.join(dir, 'results.csv')} and summary.md`);
}
if (import.meta.main) {
    const dir = process.argv[2];
    if (!dir) throw new Error('usage: bun scripts/trial-impl/score.ts <run-dir>');
    await main(dir);
}
