import * as path from 'node:path';
import type { Analysis } from '@domaintrail/analysis';
import { domainLintConfig, generateTypeScript, policyModes, type GeneratedFile, type MutationInstrumentation } from '@domaintrail/generation';
import { contextNames, semanticIROf, type DomainModel } from '@domaintrail/modeling';
import { type ResolvedConfig, ruleLevel } from '../config/config.js';

export function tsOutputs(cfg: ResolvedConfig, model: DomainModel, out = cfg.tsOut) {
    const defaultOut = path.resolve(cfg.root, out);
    const relative = (dir: string): string => path.relative(cfg.root, dir).split(path.sep).join('/');
    const dirs = Object.fromEntries(
        contextNames(model).map((c) => [c, relative(c in cfg.tsContexts ? path.resolve(cfg.root, cfg.tsContexts[c]) : defaultOut)]),
    );
    const ruleContexts = new Set<string>();
    for (const element of model.elements) {
        if (element.kind !== 'rule') continue;
        if (ruleLevel(cfg.rules, element.context) === 'tests') ruleContexts.add(element.context);
    }
    const testConfig = cfg.tsTests ?? (ruleContexts.size ? {} : undefined);
    const testsOut = testConfig && path.resolve(cfg.root, testConfig.out ?? path.join(out, 'tests'));
    const tests = testsOut ? { ...testConfig, dir: relative(testsOut), ruleContexts: [...ruleContexts] } : undefined;
    return { defaultOut, dirs, testsOut, tests };
}

/** The complete output of `dt generate ts`, before any filesystem checks or writes. */
export function tsFiles(
    cfg: ResolvedConfig,
    analysis: Analysis,
    model: DomainModel,
    { dirs, tests }: ReturnType<typeof tsOutputs>,
    ir = semanticIROf(analysis),
    instrumentation?: { mutation?: MutationInstrumentation; functionBodyDependencies?: Set<string> },
): (GeneratedFile & { file: string })[] {
    const files = generateTypeScript(model, dirs, tests, policyModes(cfg, contextNames(model)), cfg.tsModules, {
        ir,
        source: analysis.sourceModel,
        directlyIssued: analysis.stormings.commandIssuance.contradicted,
        dependencies: cfg.rules.dependencies,
        ...instrumentation,
    });
    if (cfg.tsDomain?.length) {
        files.push({ ...domainLintConfig(cfg.tsDomain), path: path.posix.join(cfg.tsOut.split(path.sep).join('/'), 'oxlint.domain.json') });
    }
    return files.map((file) => ({ ...file, file: path.resolve(cfg.root, file.path) }));
}
