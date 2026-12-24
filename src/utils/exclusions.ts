import * as vscode from 'vscode';
import { promises as fs } from 'fs';
import * as path from 'path';
import { getConfiguration } from './config';
import Logger from './logging';
import { Minimatch } from 'minimatch';
import { isWorkspaceFile } from './workspace';

import { getBaseIgnoreRules, getDirectoryIgnoreRule, isGitIgnored, matchesGitIgnore } from './git-ignore';

/**
 * Utility for managing exclusion patterns that are shared across providers
 */
export class ExclusionPatterns {
    /**
     * Get the default exclusion patterns plus any user-configured ones
     */
    public static getExclusionPatterns(): string[] {
        const defaultPatterns = [
            // Common version control directories
            '**/node_modules/**',
            '**/.git/**',
            '**/.svn/**',
            '**/.hg/**',

            // Build output directories
            '**/bin/**',
            '**/build/**',
            '**/dist/**',
            '**/target/**',
            '**/out/**',

            // Package directories
            '**/packages/**',
            '**/vendor/**',
            '**/govendor/**',
            '**/pkg/mod/**',
            '**/pkg/sumdb/**',
            '**/src/github.com/**',
            '**/src/golang.org/**',
            '**/src/google.golang.org/**',
            '**/src/go.uber.org/**',
            '**/src/gopkg.in/**',

            // IDE directories
            '**/.idea/**',
            '**/.vs/**',
            '**/.vscode/**',

            // Binary files
            '**/*.pyc',
            '**/*.class',
            '**/*.o',
            '**/*.obj',
            '**/*.exe',
            '**/*.dll',
            '**/*.so',
            '**/*.dylib',

            // Temporary and backup files
            '**/*.tmp',
            '**/*.bak',
            '**/*~',
            '**/.DS_Store',

            // Large data files
            '**/*.zip',
            '**/*.tar',
            '**/*.gz',
            '**/*.rar',
            '**/*.7z',
            '**/*.jar',
            '**/*.war',
            '**/*.ear',
            '**/*.iso',
            '**/*.pdf',
            '**/*.docx',
            '**/*.xlsx',

            // Media files
            '**/*.jpg',
            '**/*.jpeg',
            '**/*.png',
            '**/*.gif',
            '**/*.svg',
            '**/*.ico',
            '**/*.mp3',
            '**/*.mp4',
            '**/*.wav',
            '**/*.avi',

            // Log files
            '**/*.log'
        ];

        // Add any user-configured exclude patterns from settings
        const config = getConfiguration();

        if (config.exclusions && Array.isArray(config.exclusions)) {
            const allPatterns = [...defaultPatterns, ...config.exclusions];

            Logger.debug(`Loaded exclusion patterns - Default: ${defaultPatterns.length}, User: ${config.exclusions.length}, Total: ${allPatterns.length}`);
            if (config.debug && config.exclusions.length > 0) {
                Logger.debug(`User-configured exclusions: ${config.exclusions.join(', ')}`);
            }

            return allPatterns;
        }

        Logger.debug(`Loaded exclusion patterns - Default: ${defaultPatterns.length}, User: 0, Total: ${defaultPatterns.length}`);

        return defaultPatterns;
    }

    public static getFileExcludePatterns(folder: vscode.WorkspaceFolder): string[] {
        const configured = vscode.workspace.getConfiguration('files', folder.uri)
            .get<Record<string, boolean>>('exclude', {});

        return [...this.getExclusionPatterns(), ...Object.keys(configured).filter(pattern => configured[pattern] === true)];
    }

    private static compilePatterns(folder: vscode.WorkspaceFolder): Minimatch[] {
        return this.getFileExcludePatterns(folder).map(pattern =>
            new Minimatch(pattern, { dot: true, matchBase: true, nocase: true, nocomment: true, nonegate: true })
        );
    }

    /** Language providers may return dependencies outside the workspace. Keep explicit exclusions there. */
    public static externalSymbolExclusions(): Minimatch[] {
        const excluded = vscode.workspace.getConfiguration('files').get<Record<string, boolean>>('exclude', {});

        return [...(getConfiguration().exclusions ?? []), ...Object.keys(excluded).filter(key => excluded[key] === true)]
            .map(pattern => new Minimatch(pattern, { dot: true, matchBase: true, nocase: true, nocomment: true, nonegate: true }));
    }

    public static async shouldExclude(uri: vscode.Uri, isDirectory = false): Promise<boolean> {
        if (!isWorkspaceFile(uri)) {
            return true;
        }
        const folder = vscode.workspace.getWorkspaceFolder(uri);

        if (!folder) {
            return true;
        }
        const relative = path.relative(folder.uri.fsPath, uri.fsPath).split(path.sep).join('/');

        return this.compilePatterns(folder).some(pattern => pattern.match(relative) || (isDirectory && pattern.match(relative + '/')))
            || await isGitIgnored(folder.uri.fsPath, uri.fsPath, isDirectory);
    }

    public static async findFiles(folder: vscode.WorkspaceFolder, maxFiles = Infinity): Promise<vscode.Uri[]> {
        const root = folder.uri.fsPath;
        const patterns = this.compilePatterns(folder);
        const rules = await getBaseIgnoreRules(root);
        const files: vscode.Uri[] = [];

        if (matchesGitIgnore(rules, root, true)) {
            return files;
        }

        const walk = async (directory: string, relativeDirectory: string): Promise<void> => {
            rules.push(await getDirectoryIgnoreRule(directory));
            const entries = await fs.readdir(directory, { withFileTypes: true }).catch(() => []);

            for (const entry of entries) {
                const relative = relativeDirectory + entry.name;
                const absolute = path.join(directory, entry.name);
                const isDirectory = entry.isDirectory();

                if (patterns.some(pattern => pattern.match(relative) || (isDirectory && pattern.match(relative + '/')))
                    || matchesGitIgnore(rules, absolute, isDirectory)) {
                    continue;
                }
                if (isDirectory) {
                    await walk(absolute, relative + '/');
                } else if (entry.isFile() || entry.isSymbolicLink()) {
                    files.push(vscode.Uri.file(absolute));
                }
                if (files.length >= maxFiles) {
                    break;
                }
            }
            rules.pop();
        };

        await walk(root, '');

        return files;
    }
}
