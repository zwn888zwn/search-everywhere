import * as assert from 'node:assert/strict';
import { promises as fs } from 'node:fs';
import * as os from 'node:os';
import * as path from 'node:path';
import * as vscode from 'vscode';
import { ExclusionPatterns } from '../utils/exclusions';
import { updateIgnoreFile } from '../utils/git-ignore';

suite('Git ignore indexing', () => {
    test('prunes ignored directories and honours nested exceptions and rule edits', async () => {
        const folderPath = await fs.mkdtemp(path.join(os.tmpdir(), 'search-everywhere-ignore-'));
        const folder = { name: 'ignore fixture', uri: vscode.Uri.file(folderPath), index: 0 };
        const nestedIgnore = path.join(folderPath, 'nested', '.gitignore');
        const rootIgnore = path.join(folderPath, '.gitignore');
        const indexed = async () => new Set((await ExclusionPatterns.findFiles(folder))
            .map(uri => path.relative(folderPath, uri.fsPath).split(path.sep).join('/')));

        try {
            await fs.mkdir(path.join(folderPath, 'ignored', 'nested'), { recursive: true });
            await fs.mkdir(path.dirname(nestedIgnore));
            await fs.writeFile(rootIgnore, '/ignored/\n*.generated\n\\#temporary\n');
            await fs.writeFile(path.join(folderPath, 'ignored', 'nested', '.gitignore'), '!saved.ts\n');
            await fs.writeFile(path.join(folderPath, 'ignored', 'nested', 'saved.ts'), '');
            await fs.writeFile(path.join(folderPath, '#temporary'), '');
            await fs.writeFile(path.join(folderPath, 'hidden.generated'), '');
            await fs.writeFile(nestedIgnore, '!saved.generated\n');
            await fs.writeFile(path.join(folderPath, 'nested', 'saved.generated'), '');
            await fs.writeFile(path.join(folderPath, 'nested', 'new.ts'), '');

            const initial = await indexed();

            assert.ok(initial.has('nested/saved.generated'));
            assert.ok(initial.has('nested/new.ts'));
            assert.ok(!initial.has('#temporary'));
            assert.ok(!initial.has('hidden.generated'));
            assert.ok(!initial.has('ignored/nested/saved.ts'));

            await fs.writeFile(nestedIgnore, '!saved.generated\n');
            assert.equal(await updateIgnoreFile(nestedIgnore), false);

            await fs.writeFile(nestedIgnore, 'new.ts\n');
            assert.equal(await updateIgnoreFile(nestedIgnore), true);

            const changed = await indexed();

            assert.ok(!changed.has('nested/new.ts'));
            assert.ok(!changed.has('nested/saved.generated'));

            await fs.unlink(nestedIgnore);
            assert.equal(await updateIgnoreFile(nestedIgnore), true);
            assert.ok((await indexed()).has('nested/new.ts'));
        } finally {
            await fs.rm(folderPath, { recursive: true, force: true });
        }
    });
});
