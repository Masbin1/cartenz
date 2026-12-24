/**
 * Transforms an uploaded Odoo module to be compatible with Odoo Online
 * (ADR-098, Phase 2.5).
 *
 * Takes a parsed ModuleArchive and returns a TransformResult containing:
 *   - a new in-memory ZIP buffer (the transformed module)
 *   - a TransformReport listing every change made
 *
 * Transform rules applied in order:
 *   1. Rename models without x_ prefix (_name = 'some.model' → 'x_some_model')
 *   2. Rename custom fields without x_ prefix
 *   3. Fix Odoo 19 view syntax (<tree> → <list>, oe_chatter div → <chatter/>)
 *   4. Flag Bucket C items (controllers, PDF reports, method overrides) in the report
 *
 * Design note: an optional third parameter `zipBytes` may be supplied so that
 * binary files (images, fonts, etc.) are copied verbatim into the output ZIP.
 * Without it binary files are omitted from the output. The core transform logic
 * works from text content only and is unaffected.
 */

import JSZip from 'jszip';
import { ModuleArchive } from './module-archive';

// ─── Exported types ───────────────────────────────────────────────────────────

export interface ModelRename {
  readonly original: string;    // e.g. 'school.student'
  readonly transformed: string; // e.g. 'x_school_student'
  readonly filesAffected: number;
}

export interface FieldRename {
  readonly model: string;       // which model this field belongs to
  readonly original: string;    // e.g. 'full_name'
  readonly transformed: string; // e.g. 'x_full_name'
  readonly filesAffected: number;
}

export interface SyntaxFix {
  readonly file: string;
  readonly description: string; // e.g. '<tree> → <list> (3 occurrences)'
}

export interface NotTransformable {
  readonly file: string;
  readonly reason: string; // e.g. '@http.route controller'
}

export interface TransformReport {
  readonly modelRenames: readonly ModelRename[];
  readonly fieldRenames: readonly FieldRename[];
  readonly syntaxFixes: readonly SyntaxFix[];
  readonly notTransformable: readonly NotTransformable[];
  readonly filesChanged: number;
  readonly filesUnchanged: number;
}

export interface TransformResult {
  readonly zipBuffer: Buffer;
  readonly report: TransformReport;
  /** New module technical name (x_-prefixed if the root was renamed). */
  readonly newModuleName: string;
}

// ─── Internal constants ───────────────────────────────────────────────────────

/**
 * Fields that are part of the standard Odoo model API and must not be renamed
 * even when they appear in a custom model's class body.
 */
const STANDARD_FIELDS = new Set([
  'name', 'active', 'state', 'sequence', 'company_id', 'user_id', 'partner_id',
  'create_date', 'write_date', 'create_uid', 'write_uid', 'display_name', 'id',
  'message_ids', 'message_follower_ids', 'activity_ids', 'currency_id', 'color',
  'priority', 'tag_ids', 'type', 'ref', 'lang', 'tz', 'email', 'phone', 'mobile',
  'street', 'city', 'zip', 'country_id', 'website', 'image_1920', 'image_128',
]);

/** All known Odoo field class names for detecting field definitions. */
const FIELD_TYPES_ALTERNATION =
  'Char|Boolean|Integer|Float|Text|Html|Date|Datetime|Binary|Selection|' +
  'Many2one|One2many|Many2many|Reference|Monetary|Json|Properties|PropertiesDefinition';

/** Escape a string so it can be used literally inside a RegExp. */
function escapeRe(s: string): string {
  return s.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
}

// ─── Internal shapes (mutable until frozen into the report) ──────────────────

interface RawModelRename {
  original: string;
  transformed: string;
}

interface RawFieldRename {
  model: string;
  original: string;
  transformed: string;
}

// ─── Pass 1: collect renames ─────────────────────────────────────────────────

/**
 * Scan every Python file for `_name = '...'` declarations.
 * Skips names already starting with `x_`.
 */
function collectModelRenames(textFiles: Map<string, string>): RawModelRename[] {
  const renames: RawModelRename[] = [];
  const seen = new Set<string>();
  // The backreference \1 ensures the same quote character opens and closes.
  const pattern = /_name\s*=\s*(['"])([^'"]+)\1/g;

  for (const [path, content] of textFiles) {
    if (!path.endsWith('.py')) continue;
    pattern.lastIndex = 0;
    let m: RegExpExecArray | null;
    while ((m = pattern.exec(content)) !== null) {
      const name = m[2];
      if (name.startsWith('x_') || seen.has(name)) continue;
      seen.add(name);
      renames.push({ original: name, transformed: 'x_' + name.replace(/\./g, '_') });
    }
  }
  return renames;
}

/**
 * Scan every Python file for `fieldname = fields.SomeType(...)` definitions.
 * Skips fields already starting with `x_`, those starting with `_` (private
 * Odoo convention), and those in STANDARD_FIELDS.
 * Associates each field with the nearest preceding `_name = '...'` in the
 * same file.
 */
function collectFieldRenames(textFiles: Map<string, string>): RawFieldRename[] {
  const renames: RawFieldRename[] = [];
  const seen = new Set<string>(); // prevent duplicate entries in the report
  const fieldPattern = new RegExp(
    `^[ \\t]+([a-zA-Z][a-zA-Z0-9_]*)\\s*=\\s*fields\\.(?:${FIELD_TYPES_ALTERNATION})\\s*[\\(,]`,
    'gm',
  );
  const namePattern = /_name\s*=\s*(['"])([^'"]+)\1/g;

  for (const [path, content] of textFiles) {
    if (!path.endsWith('.py')) continue;

    // Build a sorted list of (charOffset, modelName) for all _name declarations.
    const modelByPos: Array<[number, string]> = [];
    namePattern.lastIndex = 0;
    let nm: RegExpExecArray | null;
    while ((nm = namePattern.exec(content)) !== null) {
      modelByPos.push([nm.index, nm[2]]);
    }

    /** Model name active at a given character offset. */
    function modelAt(pos: number): string {
      let result = 'unknown';
      for (const [namePos, name] of modelByPos) {
        if (namePos <= pos) result = name;
        else break;
      }
      return result;
    }

    fieldPattern.lastIndex = 0;
    let fm: RegExpExecArray | null;
    while ((fm = fieldPattern.exec(content)) !== null) {
      const fieldName = fm[1];
      if (
        fieldName.startsWith('x_') ||
        fieldName.startsWith('_') ||
        STANDARD_FIELDS.has(fieldName) ||
        seen.has(fieldName)
      ) {
        continue;
      }
      seen.add(fieldName);
      renames.push({
        model: modelAt(fm.index),
        original: fieldName,
        transformed: 'x_' + fieldName,
      });
    }
  }
  return renames;
}

// ─── Pass 2: apply renames ───────────────────────────────────────────────────

/**
 * Replace all references to a dotted model name (e.g. `school.student`) in a
 * single file's text.
 *
 * Model names always appear in one of three forms:
 *   - Quoted string: `'school.student'` or `"school.student"`
 *   - XML text node: `>school.student<`
 *   - Bare in an attribute value: `model="school.student"` — already covered
 *     by the quoted-string pattern when the quote character is included.
 *
 * The backreference `\1` ensures opening and closing quotes match, so
 * `'school.student.registration'` is NOT matched.
 */
function applyModelRename(content: string, rename: RawModelRename): string {
  const escapedOld = escapeRe(rename.original);
  // Quoted string form (Python strings and XML attribute values):
  const quotedPattern = new RegExp(`(['"])${escapedOld}\\1`, 'g');
  let result = content.replace(quotedPattern, `$1${rename.transformed}$1`);
  // Unquoted XML text-node form: `>school.student<`
  const textNodePattern = new RegExp(`(>)${escapedOld}(<)`, 'g');
  result = result.replace(textNodePattern, `$1${rename.transformed}$2`);
  return result;
}

/**
 * Replace all references to a field name (a plain identifier) in a single
 * file's text. `\b` word-boundary matching ensures that `full_name` does NOT
 * accidentally match inside `full_name_extended` or `x_full_name`.
 */
function applyFieldRename(content: string, rename: RawFieldRename): string {
  const escapedOld = escapeRe(rename.original);
  const pattern = new RegExp(`\\b${escapedOld}\\b`, 'g');
  return content.replace(pattern, rename.transformed);
}

// ─── Pass 2: syntax fixes ────────────────────────────────────────────────────

interface SyntaxFixAccum {
  content: string;
  fixes: SyntaxFix[];
}

/**
 * Apply all Odoo 19 / Online XML syntax fixes to one file and return the
 * updated content plus any SyntaxFix entries generated.
 */
function applySyntaxFixes(path: string, content: string): SyntaxFixAccum {
  const fixes: SyntaxFix[] = [];
  let result = content;

  // <tree …> → <list …>  (opening tag only, not closing)
  const treeOpenCount = (result.match(/<tree\b/g) ?? []).length;
  if (treeOpenCount > 0) {
    result = result.replace(/<tree\b/g, '<list');
    fixes.push({ file: path, description: `<tree> → <list> (${treeOpenCount} occurrence${treeOpenCount !== 1 ? 's' : ''})` });
  }

  // </tree> → </list>
  const treeCloseCount = (result.match(/<\/tree>/g) ?? []).length;
  if (treeCloseCount > 0) {
    result = result.replace(/<\/tree>/g, '</list>');
    fixes.push({ file: path, description: `</tree> → </list> (${treeCloseCount} occurrence${treeCloseCount !== 1 ? 's' : ''})` });
  }

  // view_mode="tree,form" → "list,form"  and  view_mode="tree" → "list"
  // Also handle single-quoted and other orderings containing "tree".
  const viewModeCount = (result.match(/view_mode=["'][^"']*tree[^"']*["']/g) ?? []).length;
  if (viewModeCount > 0) {
    result = result.replace(
      /(view_mode=["'][^"']*)tree([^"']*["'])/g,
      '$1list$2',
    );
    fixes.push({ file: path, description: `view_mode tree → list (${viewModeCount} occurrence${viewModeCount !== 1 ? 's' : ''})` });
  }

  // <div class="oe_chatter"> … </div>  →  <chatter/>
  // We handle both single-line and multi-line forms.
  const beforeChatter = result;
  // Single-line (no content between tags):
  result = result.replace(/<div\s+class="oe_chatter">\s*<\/div>/g, '<chatter/>');
  // Multi-line (non-greedy):
  result = result.replace(/<div\s+class="oe_chatter">[\s\S]*?<\/div>/g, '<chatter/>');
  if (result !== beforeChatter) {
    const replaced = (beforeChatter.match(/<div\s+class="oe_chatter"/g) ?? []).length;
    if (replaced > 0) {
      fixes.push({ file: path, description: `oe_chatter div → <chatter/> (${replaced} occurrence${replaced !== 1 ? 's' : ''})` });
    }
  }

  return { content: result, fixes };
}

// ─── Pass 1: detect NotTransformable items ───────────────────────────────────

function collectNotTransformable(textFiles: Map<string, string>): NotTransformable[] {
  const items: NotTransformable[] = [];

  for (const [path, content] of textFiles) {
    if (path.endsWith('.py')) {
      // HTTP controllers
      if (/@http\.route\b/.test(content)) {
        items.push({ file: path, reason: '@http.route controller — requires Python server' });
      }
      // Method overrides on existing models
      const methodPattern = /^\s+def\s+(write|create|unlink|action_\w+|_compute_\w+|_check_\w+|_onchange_\w+)\s*\(/gm;
      let mm: RegExpExecArray | null;
      const seen = new Set<string>();
      while ((mm = methodPattern.exec(content)) !== null) {
        const name = mm[1];
        if (!seen.has(name)) {
          seen.add(name);
          items.push({ file: path, reason: `method override: def ${name}(...) — requires Python server` });
        }
      }
    }

    if (path.endsWith('.xml')) {
      // PDF / report actions
      if (/ir\.actions\.report/.test(content)) {
        items.push({ file: path, reason: 'ir.actions.report (PDF report) — requires Python server' });
      }
    }
  }

  return items;
}

// ─── Main transform function ─────────────────────────────────────────────────

/**
 * Transform an Odoo module archive to be compatible with Odoo Online.
 *
 * @param archive         Parsed module (from ModuleArchive.open).
 * @param originalFilename Original upload filename, used to derive the module
 *                        name when the archive is not wrapped in a root folder.
 * @param zipBytes        Optional: the raw ZIP buffer. When supplied, binary
 *                        files (images, fonts, etc.) are copied verbatim into
 *                        the output ZIP. Without it, binary files are omitted.
 */
export async function transformModule(
  archive: ModuleArchive,
  originalFilename: string,
  zipBytes?: Buffer,
): Promise<TransformResult> {
  const listing = archive.list();
  const allPaths = Object.entries(listing.directories).flatMap(([dir, names]) =>
    names.map((n) => (dir === '.' ? n : `${dir}/${n}`)),
  );

  // ── Read all text files ────────────────────────────────────────────────────
  const textFiles = new Map<string, string>();
  for (const path of allPaths) {
    const entry = archive.entry(path);
    if (!entry || !entry.text) continue;
    try {
      const { content } = await archive.read(path);
      textFiles.set(path, content);
    } catch {
      // Oversize or truly binary despite the extension: skip gracefully.
    }
  }

  // ── Collect renames (pass 1) ───────────────────────────────────────────────
  const rawModelRenames = collectModelRenames(textFiles);
  const rawFieldRenames = collectFieldRenames(textFiles);
  const notTransformable = collectNotTransformable(textFiles);

  // ── Apply renames and fixes (pass 2) ──────────────────────────────────────
  // Track per-rename which files were actually changed.
  const modelFilesAffected = new Map<string, number>(
    rawModelRenames.map((r) => [r.original, 0]),
  );
  const fieldFilesAffected = new Map<string, number>(
    rawFieldRenames.map((r) => [r.original, 0]),
  );

  const transformedFiles = new Map<string, string>(); // path → new content
  const allSyntaxFixes: SyntaxFix[] = [];
  let filesChanged = 0;
  let filesUnchanged = 0;

  for (const [path, original] of textFiles) {
    let content = original;

    // Rule 1: model renames
    for (const rename of rawModelRenames) {
      const after = applyModelRename(content, rename);
      if (after !== content) {
        modelFilesAffected.set(rename.original, (modelFilesAffected.get(rename.original) ?? 0) + 1);
        content = after;
      }
    }

    // Rule 2: field renames
    for (const rename of rawFieldRenames) {
      const after = applyFieldRename(content, rename);
      if (after !== content) {
        fieldFilesAffected.set(rename.original, (fieldFilesAffected.get(rename.original) ?? 0) + 1);
        content = after;
      }
    }

    // Rule 3: XML syntax fixes
    if (path.endsWith('.xml')) {
      const { content: fixed, fixes } = applySyntaxFixes(path, content);
      allSyntaxFixes.push(...fixes);
      content = fixed;
    }

    if (content !== original) {
      filesChanged += 1;
    } else {
      filesUnchanged += 1;
    }
    transformedFiles.set(path, content);
  }

  // ── Build the output ZIP ───────────────────────────────────────────────────
  const originalModuleRoot = listing.moduleRoot;
  const newModuleName = originalModuleRoot.startsWith('x_')
    ? originalModuleRoot
    : 'x_' + originalModuleRoot;

  const outZip = new JSZip();

  // Copy binary files verbatim when the original bytes are available.
  if (zipBytes !== undefined) {
    let srcZip: JSZip;
    try {
      srcZip = await JSZip.loadAsync(zipBytes);
    } catch {
      srcZip = new JSZip();
    }

    for (const path of allPaths) {
      const entry = archive.entry(path);
      if (!entry || entry.text) continue; // text files handled below

      // The original archive may have stripped a root-folder prefix; look for
      // both the bare path and the wrapped form.
      const candidates = [
        `${originalModuleRoot}/${path}`,
        path,
      ];
      for (const candidate of candidates) {
        const srcFile = srcZip.file(candidate);
        if (srcFile) {
          const buf = await srcFile.async('nodebuffer');
          outZip.file(`${newModuleName}/${path}`, buf);
          break;
        }
      }
    }
  }

  // Write all transformed text files.
  for (const [path, content] of transformedFiles) {
    outZip.file(`${newModuleName}/${path}`, content);
  }

  const zipBuffer = await outZip.generateAsync({
    type: 'nodebuffer',
    compression: 'DEFLATE',
  });

  // ── Assemble the report ────────────────────────────────────────────────────
  const modelRenames: ModelRename[] = rawModelRenames.map((r) => ({
    original: r.original,
    transformed: r.transformed,
    filesAffected: modelFilesAffected.get(r.original) ?? 0,
  }));

  const fieldRenames: FieldRename[] = rawFieldRenames.map((r) => ({
    model: r.model,
    original: r.original,
    transformed: r.transformed,
    filesAffected: fieldFilesAffected.get(r.original) ?? 0,
  }));

  // originalFilename is carried through for future use (e.g. logging, naming).
  void originalFilename;

  return {
    zipBuffer,
    report: {
      modelRenames,
      fieldRenames,
      syntaxFixes: allSyntaxFixes,
      notTransformable,
      filesChanged,
      filesUnchanged,
    },
    newModuleName,
  };
}
