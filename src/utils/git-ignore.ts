import { execFile } from 'node:child_process';
import { promises as fs } from 'node:fs';
import * as os from 'node:os';
import * as path from 'node:path';
import { promisify } from 'node:util';
import ignore, { Ignore } from 'ignore';

const git = promisify(execFile);

interface Rule {
    base: string;
    matcher: Ignore;
}

export interface IgnoreScope {
    globalFile: string;
    sources: { file: string; base: string }[];
}

const scopes = new Map<string, Promise<IgnoreScope>>();
const files = new Map<string, Promise<{ content: string; matcher: Ignore }>>();

export function resetIgnoreRules(): void {
    scopes.clear();
    files.clear();
}

async function gitPath(cwd: string, ...args: string[]): Promise<string | undefined> {
    try {
        const { stdout } = await git('git', args, { cwd, encoding: 'utf8', timeout: 3000, windowsHide: true });

        return stdout.replace(/\r?\n$/, '') || undefined;
    } catch {
        return undefined;
    }
}

export function getIgnoreScope(folder: string): Promise<IgnoreScope> {
    let pending = scopes.get(folder);

    if (!pending) {
        pending = loadIgnoreScope(folder);
        scopes.set(folder, pending);
    }

    return pending;
}

async function loadIgnoreScope(folder: string): Promise<IgnoreScope> {
    const [repoRoot, configuredGlobal, repoExclude] = await Promise.all([
        gitPath(folder, 'rev-parse', '--show-toplevel'),
        gitPath(folder, 'config', '--path', '--get', 'core.excludesFile'),
        gitPath(folder, 'rev-parse', '--git-path', 'info/exclude')
    ]);
    const root = path.resolve(repoRoot ?? folder);
    const globalFile = configuredGlobal
        ? path.resolve(folder, configuredGlobal)
        : path.join(process.env.XDG_CONFIG_HOME || path.join(os.homedir(), '.config'), 'git', 'ignore');
    const sources = [{ file: globalFile, base: root }];

    if (repoRoot && repoExclude) {
        sources.push({ file: path.resolve(folder, repoExclude), base: root });
    }
    const parentSources: IgnoreScope['sources'] = [];

    if (root !== folder) {
        for (let directory = path.dirname(folder); isUnder(root, directory); directory = path.dirname(directory)) {
            parentSources.push({ file: path.join(directory, '.gitignore'), base: directory });
            if (directory === root) {
                break;
            }
        }
    }

    return { globalFile, sources: [...sources, ...parentSources.reverse()] };
}

function isUnder(root: string, file: string): boolean {
    const relative = path.relative(root, file);

    return relative !== '..' && !relative.startsWith('..' + path.sep) && !path.isAbsolute(relative);
}

async function readIgnoreFile(file: string): Promise<{ content: string; matcher: Ignore }> {
    const content = await fs.readFile(file, 'utf8').catch(() => '');

    return { content, matcher: ignore({ ignorecase: false }).add(content) };
}

export async function updateIgnoreFile(file: string): Promise<boolean> {
    const previous = files.get(file);
    const current = readIgnoreFile(file);

    files.set(file, current);
    const [before, after] = await Promise.all([previous, current]);

    return (before?.content ?? '') !== after.content;
}

async function loadRule(file: string, base: string): Promise<Rule> {
    let pending = files.get(file);

    if (!pending) {
        pending = readIgnoreFile(file);
        files.set(file, pending);
    }

    return { base, matcher: (await pending).matcher };
}

export async function getBaseIgnoreRules(folder: string): Promise<Rule[]> {
    const { sources } = await getIgnoreScope(folder);

    return Promise.all(sources.map(({ file, base }) => loadRule(file, base)));
}

export function getDirectoryIgnoreRule(directory: string): Promise<Rule> {
    return loadRule(path.join(directory, '.gitignore'), directory);
}

export function matchesGitIgnore(rules: readonly Rule[], file: string, isDirectory: boolean): boolean {
    let ignored = false;

    for (const { base, matcher } of rules) {
        const relative = path.relative(base, file).split(path.sep).join('/');

        if (relative && !relative.startsWith('../') && relative !== '..') {
            const result = matcher.test(relative + (isDirectory ? '/' : ''));

            if (result.ignored || result.unignored) {
                ignored = result.ignored;
            }
        }
    }

    return ignored;
}

export async function isGitIgnored(folder: string, file: string, isDirectory = false): Promise<boolean> {
    const rules = await getBaseIgnoreRules(folder);

    if (matchesGitIgnore(rules, folder, true)) {
        return true;
    }
    const parts = path.relative(folder, file).split(path.sep);
    let directory = folder;

    for (let index = 0; index < parts.length; index++) {
        rules.push(await getDirectoryIgnoreRule(directory));
        directory = path.join(directory, parts[index]);
        if (matchesGitIgnore(rules, directory, isDirectory || index < parts.length - 1)) {
            return true;
        }
    }

    return false;
}
