import JSZip from 'jszip';

/**
 * A read-only view of an uploaded Odoo module (ADR-098).
 *
 * The archive is untrusted input from a person's machine. Everything that can
 * go wrong with one is refused here, once, so the two tools that read it never
 * see a path or a size they have to be suspicious of:
 *
 *   - a path that climbs out (`..`), is absolute, or names a drive;
 *   - a symlink or other non-file entry;
 *   - a "zip bomb": a small archive that inflates to gigabytes. The declared
 *     uncompressed sizes are summed BEFORE anything is inflated, and the archive
 *     is refused when the total, the file count or any one file is over its cap.
 *
 * Nothing is ever written to disk from here; the module is read straight from
 * the archive's bytes.
 */

/** Limits, in one place so the tools and the upload agree on them. */
export const MODULE_LIMITS = {
  /** The uploaded .zip itself. */
  archiveBytes: 20 * 1024 * 1024,
  /** Sum of every file's uncompressed size: the zip-bomb guard. */
  totalUncompressedBytes: 60 * 1024 * 1024,
  /** Files in the archive. */
  fileCount: 3_000,
  /** One file returned to the model in one call. */
  readBytes: 100 * 1024,
} as const;

/** Extensions the agent may read as text. Anything else is listed but not read. */
const TEXT_EXTENSIONS = new Set([
  'py', 'xml', 'csv', 'json', 'txt', 'md', 'rst', 'js', 'ts', 'css', 'scss', 'html', 'po', 'pot',
  'yml', 'yaml', 'ini', 'cfg', 'toml', 'sql', 'qweb',
]);

export class ModuleArchiveError extends Error {
  constructor(message: string) {
    super(message);
    this.name = 'ModuleArchiveError';
  }
}

export interface ModuleFileEntry {
  /** Path relative to the module root, forward slashes. */
  readonly path: string;
  readonly sizeBytes: number;
  readonly text: boolean;
}

export interface ModuleListing {
  /** The module's top-level directory name, or the archive's own name stem. */
  readonly moduleRoot: string;
  readonly totalFiles: number;
  /** Directory ("." for the root) to the file names in it. */
  readonly directories: Record<string, string[]>;
}

export interface ModuleFileContent {
  readonly path: string;
  readonly sizeBytes: number;
  readonly content: string;
}

/**
 * Normalises an archive entry name, or returns null for one that must be
 * refused. Backslashes are treated as separators so a Windows-made zip cannot
 * smuggle `..\\` past the check.
 */
export function safeEntryPath(name: string): string | null {
  const unified = name.replace(/\\/g, '/');
  if (unified.startsWith('/') || /^[A-Za-z]:/.test(unified)) return null;
  const segments: string[] = [];
  for (const segment of unified.split('/')) {
    if (segment === '' || segment === '.') continue;
    if (segment === '..') return null;
    if (segment.includes('\0')) return null;
    segments.push(segment);
  }
  return segments.length > 0 ? segments.join('/') : null;
}

/**
 * A path the model asked for, checked the way an entry name is, plus the
 * `..` rule stated plainly (the model is given the message).
 */
export function requestedPath(raw: unknown): { path: string } | { error: string } {
  if (typeof raw !== 'string' || raw.trim() === '') {
    return { error: 'path is required' };
  }
  if (raw.length > 512) return { error: 'path is too long' };
  if (raw.replace(/\\/g, '/').split('/').includes('..')) {
    return { error: "Invalid path: paths must not contain '..'" };
  }
  const safe = safeEntryPath(raw);
  if (!safe) return { error: `Invalid path: ${raw}` };
  return { path: safe };
}

function extensionOf(path: string): string {
  const name = path.slice(path.lastIndexOf('/') + 1);
  const dot = name.lastIndexOf('.');
  return dot <= 0 ? '' : name.slice(dot + 1).toLowerCase();
}

function isTextPath(path: string): boolean {
  const name = path.slice(path.lastIndexOf('/') + 1);
  // Extensionless names Odoo modules carry (LICENSE, README) are text.
  if (!name.includes('.')) return true;
  return TEXT_EXTENSIONS.has(extensionOf(path));
}

/** The declared uncompressed size of an entry, without inflating it. */
function declaredSize(file: JSZip.JSZipObject): number {
  const data = (file as unknown as { _data?: { uncompressedSize?: number } })._data;
  return typeof data?.uncompressedSize === 'number' ? data.uncompressedSize : 0;
}

export class ModuleArchive {
  private constructor(
    private readonly entries: Map<string, JSZip.JSZipObject>,
    private readonly files: Map<string, ModuleFileEntry>,
    /** Prefix removed from every entry (the single wrapping folder, if any). */
    readonly moduleRoot: string,
  ) {}

  /**
   * Opens an archive and validates all of it. Throws ModuleArchiveError with a
   * message fit to show the person, so a refused upload says why.
   */
  static async open(bytes: Buffer, fallbackName = 'module'): Promise<ModuleArchive> {
    if (bytes.length === 0) throw new ModuleArchiveError('The uploaded file is empty.');
    if (bytes.length > MODULE_LIMITS.archiveBytes) {
      throw new ModuleArchiveError(
        `The archive is ${(bytes.length / 1024 / 1024).toFixed(1)} MB; the limit is ` +
          `${MODULE_LIMITS.archiveBytes / 1024 / 1024} MB.`,
      );
    }

    let zip: JSZip;
    try {
      zip = await JSZip.loadAsync(bytes);
    } catch {
      throw new ModuleArchiveError('That file is not a valid .zip archive.');
    }

    const raw = Object.values(zip.files).filter((entry) => !entry.dir);
    if (raw.length === 0) throw new ModuleArchiveError('The archive contains no files.');
    if (raw.length > MODULE_LIMITS.fileCount) {
      throw new ModuleArchiveError(
        `The archive has ${raw.length} files; the limit is ${MODULE_LIMITS.fileCount}.`,
      );
    }

    // Validate every entry and total the declared sizes before reading any.
    const named: { entry: JSZip.JSZipObject; path: string; size: number }[] = [];
    let total = 0;
    for (const entry of raw) {
      // JSZip rewrites `../x` to `x` in `name` and keeps what the archive really
      // said in `unsafeOriginalName`. Checking `name` would never see an attack,
      // so the check is made on the original and the sanitised name is ignored.
      const original =
        (entry as unknown as { unsafeOriginalName?: string }).unsafeOriginalName ?? entry.name;
      const path = safeEntryPath(original);
      if (!path) {
        throw new ModuleArchiveError(
          `The archive contains an unsafe path ("${original.slice(0, 80)}"). ` +
            'Paths must be relative and must not climb out of the module.',
        );
      }
      const unixPermissions = (entry as unknown as { unixPermissions?: number | null }).unixPermissions;
      // 0o120000 is a symlink: refused, because following it reads outside the module.
      if (typeof unixPermissions === 'number' && (unixPermissions & 0o170000) === 0o120000) {
        throw new ModuleArchiveError(`The archive contains a symbolic link ("${path}"), which is not allowed.`);
      }
      const size = declaredSize(entry);
      if (size > MODULE_LIMITS.totalUncompressedBytes) {
        throw new ModuleArchiveError(`"${path}" is too large when unpacked.`);
      }
      total += size;
      if (total > MODULE_LIMITS.totalUncompressedBytes) {
        throw new ModuleArchiveError(
          `The archive unpacks to more than ${MODULE_LIMITS.totalUncompressedBytes / 1024 / 1024} MB, ` +
            'which is over the limit.',
        );
      }
      named.push({ entry, path, size });
    }

    // Junk that archive tools add: never part of the module.
    const kept = named.filter(
      ({ path }) =>
        !path.startsWith('__MACOSX/') &&
        !path.split('/').some((segment) => segment === '.DS_Store' || segment === '.git') &&
        !path.endsWith('.pyc') &&
        !path.includes('/__pycache__/'),
    );
    if (kept.length === 0) throw new ModuleArchiveError('The archive contains no module files.');

    // Zips made by "compress folder" wrap everything in one directory; that
    // directory is the module root and is removed from every path.
    const firstSegments = new Set(kept.map(({ path }) => path.split('/')[0]));
    const wrapped =
      firstSegments.size === 1 && kept.every(({ path }) => path.includes('/'))
        ? [...firstSegments][0]
        : null;
    const root = wrapped ?? fallbackName.replace(/\.zip$/i, '');

    const files = new Map<string, ModuleFileEntry>();
    const byPath = new Map<string, JSZip.JSZipObject>();
    for (const { entry, path, size } of kept) {
      const relative = wrapped ? path.slice(wrapped.length + 1) : path;
      files.set(relative, { path: relative, sizeBytes: size, text: isTextPath(relative) });
      byPath.set(relative, entry);
    }

    if (!files.has('__manifest__.py') && !files.has('__openerp__.py')) {
      throw new ModuleArchiveError(
        'No __manifest__.py was found at the top of the module, so this does not look like an ' +
          'Odoo module. Zip the module folder itself (the folder that contains __manifest__.py).',
      );
    }

    return new ModuleArchive(byPath, files, root);
  }

  list(): ModuleListing {
    const directories: Record<string, string[]> = {};
    for (const path of [...this.files.keys()].sort()) {
      const slash = path.lastIndexOf('/');
      const dir = slash === -1 ? '.' : path.slice(0, slash);
      const name = slash === -1 ? path : path.slice(slash + 1);
      (directories[dir] ??= []).push(name);
    }
    return { moduleRoot: this.moduleRoot, totalFiles: this.files.size, directories };
  }

  entry(path: string): ModuleFileEntry | undefined {
    return this.files.get(path);
  }

  /**
   * One file's text. Refuses a missing file, a binary file and an oversize file
   * with the messages the tool contract specifies, so the model can act on them.
   */
  async read(path: string): Promise<ModuleFileContent> {
    const entry = this.files.get(path);
    if (!entry) throw new ModuleArchiveError(`File not found: ${path}`);
    if (!entry.text) {
      throw new ModuleArchiveError(
        `Cannot read binary file: ${path}. Only text files are supported.`,
      );
    }
    if (entry.sizeBytes > MODULE_LIMITS.readBytes) {
      throw new ModuleArchiveError(
        `File too large: ${path} (${Math.ceil(entry.sizeBytes / 1024)} KB). ` +
          `Maximum is ${MODULE_LIMITS.readBytes / 1024} KB per call.`,
      );
    }
    const file = this.entries.get(path);
    if (!file) throw new ModuleArchiveError(`File not found: ${path}`);
    const buffer = await file.async('nodebuffer');
    // The declared size can lie; the real one is what counts.
    if (buffer.length > MODULE_LIMITS.readBytes) {
      throw new ModuleArchiveError(
        `File too large: ${path} (${Math.ceil(buffer.length / 1024)} KB). ` +
          `Maximum is ${MODULE_LIMITS.readBytes / 1024} KB per call.`,
      );
    }
    if (buffer.includes(0)) {
      throw new ModuleArchiveError(
        `Cannot read binary file: ${path}. Only text files are supported.`,
      );
    }
    return { path, sizeBytes: buffer.length, content: buffer.toString('utf8') };
  }
}
