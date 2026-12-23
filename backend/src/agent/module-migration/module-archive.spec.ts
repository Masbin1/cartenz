import JSZip from 'jszip';
import {
  MODULE_LIMITS,
  ModuleArchive,
  ModuleArchiveError,
  requestedPath,
  safeEntryPath,
} from './module-archive';

async function zipOf(
  files: Record<string, string | Buffer>,
  options: { symlink?: string[] } = {},
): Promise<Buffer> {
  const zip = new JSZip();
  for (const [name, content] of Object.entries(files)) {
    zip.file(name, content, options.symlink?.includes(name) ? { unixPermissions: 0o120777 } : {});
  }
  return zip.generateAsync({ type: 'nodebuffer', platform: 'UNIX', compression: 'DEFLATE' });
}

const MANIFEST = "{'name': 'Demo', 'version': '18.0.1.0.0'}";

describe('safeEntryPath', () => {
  it('accepts a plain relative path and normalises separators', () => {
    expect(safeEntryPath('models/hr_expense.py')).toBe('models/hr_expense.py');
    expect(safeEntryPath('./models//a.py')).toBe('models/a.py');
    expect(safeEntryPath('models\\a.py')).toBe('models/a.py');
  });

  it.each([
    ['climbs out', '../etc/passwd'],
    ['climbs out in the middle', 'a/../../b'],
    ['climbs out with backslashes', '..\\..\\boot.ini'],
    ['absolute', '/etc/passwd'],
    ['drive letter', 'C:\\Windows\\x'],
    ['nul byte', 'a\0b.py'],
    ['empty', ''],
    ['only dots', './.'],
  ])('refuses a path that %s', (_label, name) => {
    expect(safeEntryPath(name)).toBeNull();
  });
});

describe('requestedPath', () => {
  it('names the rule when the model asks to climb out', () => {
    expect(requestedPath('../secret')).toEqual({
      error: "Invalid path: paths must not contain '..'",
    });
  });

  it('refuses a missing or non-string path', () => {
    expect(requestedPath(undefined)).toEqual({ error: 'path is required' });
    expect(requestedPath('   ')).toEqual({ error: 'path is required' });
    expect(requestedPath(42)).toEqual({ error: 'path is required' });
  });

  it('refuses an absolute path', () => {
    expect(requestedPath('/etc/passwd')).toEqual({ error: 'Invalid path: /etc/passwd' });
  });

  it('accepts a normal path', () => {
    expect(requestedPath('models/a.py')).toEqual({ path: 'models/a.py' });
  });
});

describe('ModuleArchive.open', () => {
  it('lists files grouped by directory, relative to the module root', async () => {
    const bytes = await zipOf({
      '__manifest__.py': MANIFEST,
      '__init__.py': '',
      'models/__init__.py': '',
      'models/hr_expense.py': 'x = 1',
      'views/hr_expense_views.xml': '<odoo/>',
    });
    const archive = await ModuleArchive.open(bytes, 'pb_expense_golive.zip');
    const listing = archive.list();

    expect(listing.moduleRoot).toBe('pb_expense_golive');
    expect(listing.totalFiles).toBe(5);
    expect(listing.directories['.']).toEqual(['__init__.py', '__manifest__.py']);
    expect(listing.directories['models']).toEqual(['__init__.py', 'hr_expense.py']);
    expect(listing.directories['views']).toEqual(['hr_expense_views.xml']);
  });

  it('removes the single wrapping folder a "compress folder" zip adds', async () => {
    const bytes = await zipOf({
      'pb_expense_golive/__manifest__.py': MANIFEST,
      'pb_expense_golive/models/a.py': 'x = 1',
    });
    const archive = await ModuleArchive.open(bytes);

    expect(archive.moduleRoot).toBe('pb_expense_golive');
    expect(archive.list().directories['.']).toEqual(['__manifest__.py']);
    expect((await archive.read('models/a.py')).content).toBe('x = 1');
  });

  it('drops archive junk: __MACOSX, .DS_Store, .git, bytecode', async () => {
    const bytes = await zipOf({
      '__manifest__.py': MANIFEST,
      '__MACOSX/._a': 'junk',
      '.DS_Store': 'junk',
      '.git/config': 'junk',
      'models/__pycache__/a.cpython-312.pyc': 'junk',
      'models/b.pyc': 'junk',
      'models/a.py': 'x = 1',
    });
    const archive = await ModuleArchive.open(bytes);
    expect(archive.list().totalFiles).toBe(2);
  });

  it('refuses an empty upload', async () => {
    await expect(ModuleArchive.open(Buffer.alloc(0))).rejects.toThrow('The uploaded file is empty.');
  });

  it('refuses a file that is not a zip', async () => {
    await expect(ModuleArchive.open(Buffer.from('this is plain text, not a zip'))).rejects.toThrow(
      'not a valid .zip archive',
    );
  });

  it('refuses a zip with no manifest, saying what to do', async () => {
    const bytes = await zipOf({ 'readme.txt': 'hello' });
    await expect(ModuleArchive.open(bytes)).rejects.toThrow(/No __manifest__\.py.*Zip the module folder/s);
  });

  it('refuses an entry whose path climbs out of the module', async () => {
    const zip = new JSZip();
    zip.file('__manifest__.py', MANIFEST);
    zip.file('../evil.py', 'x');
    const bytes = await zip.generateAsync({ type: 'nodebuffer' });
    await expect(ModuleArchive.open(bytes)).rejects.toThrow('unsafe path');
  });

  it('refuses a symbolic link, which would read outside the module', async () => {
    const bytes = await zipOf(
      { '__manifest__.py': MANIFEST, 'link.py': '/etc/passwd' },
      { symlink: ['link.py'] },
    );
    await expect(ModuleArchive.open(bytes)).rejects.toThrow('symbolic link');
  });

  it('refuses an archive over the size limit before reading it', async () => {
    const big = Buffer.alloc(MODULE_LIMITS.archiveBytes + 1);
    await expect(ModuleArchive.open(big)).rejects.toThrow(/limit is 20 MB/);
  });

  it('refuses a zip bomb by the declared unpacked size, without inflating it', async () => {
    // 70 MB of zeros compresses to a few tens of KB: tiny to upload, huge to unpack.
    const bomb = Buffer.alloc(70 * 1024 * 1024, 0);
    const bytes = await zipOf({ '__manifest__.py': MANIFEST, 'data/bomb.xml': bomb });
    expect(bytes.length).toBeLessThan(MODULE_LIMITS.archiveBytes);

    const started = Date.now();
    await expect(ModuleArchive.open(bytes)).rejects.toThrow(/too large when unpacked|unpacks to more/);
    // Refused from the headers, so it must not have taken time inflating 70 MB.
    expect(Date.now() - started).toBeLessThan(2_000);
  });

  it('refuses an archive with too many files', async () => {
    const files: Record<string, string> = { '__manifest__.py': MANIFEST };
    for (let i = 0; i < MODULE_LIMITS.fileCount + 1; i += 1) files[`d/f${i}.txt`] = 'x';
    await expect(ModuleArchive.open(await zipOf(files))).rejects.toThrow(/files; the limit is/);
  });

  it('throws ModuleArchiveError so callers can show the message to the person', async () => {
    await expect(ModuleArchive.open(Buffer.from('nope'))).rejects.toBeInstanceOf(ModuleArchiveError);
  });
});

describe('ModuleArchive.read', () => {
  async function archive() {
    return ModuleArchive.open(
      await zipOf({
        '__manifest__.py': MANIFEST,
        'models/a.py': '# -*- coding: utf-8 -*-\nx = 1\n',
        'static/icon.png': Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x00, 0x01, 0x02]),
        'data/big.xml': 'x'.repeat(MODULE_LIMITS.readBytes + 1),
        'data/null.xml': Buffer.from('ab\0cd'),
      }),
    );
  }

  it('returns the text and its size', async () => {
    const result = await (await archive()).read('models/a.py');
    expect(result).toEqual({ path: 'models/a.py', sizeBytes: 30, content: '# -*- coding: utf-8 -*-\nx = 1\n' });
  });

  it('says a file is missing, naming it', async () => {
    await expect((await archive()).read('models/none.py')).rejects.toThrow(
      'File not found: models/none.py',
    );
  });

  it('refuses a binary file by extension', async () => {
    await expect((await archive()).read('static/icon.png')).rejects.toThrow(
      'Cannot read binary file: static/icon.png. Only text files are supported.',
    );
  });

  it('refuses a text-named file that contains a NUL byte', async () => {
    await expect((await archive()).read('data/null.xml')).rejects.toThrow('Cannot read binary file');
  });

  it('refuses a file over 100 KB, with its size and the limit', async () => {
    await expect((await archive()).read('data/big.xml')).rejects.toThrow(
      /File too large: data\/big\.xml \(\d+ KB\)\. Maximum is 100 KB per call\./,
    );
  });
});
