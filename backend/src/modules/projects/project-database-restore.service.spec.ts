import { summariseError } from './project-database-restore.service';

describe('summariseError', () => {
  it('reports the script\'s own ERROR line', () => {
    expect(summariseError("Loading...\nERROR: Database 'x_y' already exists. Choose another label.\n")).toBe(
      "Database 'x_y' already exists. Choose another label.",
    );
  });

  it('adds the last traceback line after a failed load', () => {
    const out = [
      'ERROR: loading the backup failed (exit 1). Last lines:',
      'Traceback (most recent call last):',
      'psycopg2.errors.DiskFull: could not extend file',
      'ERROR: restore failed; removing the partial database \'x_y\'.',
    ].join('\n');
    expect(summariseError(out)).toBe(
      'loading the backup failed (exit 1). Last lines: psycopg2.errors.DiskFull: could not extend file',
    );
  });

  it('falls back to the last line', () => {
    expect(summariseError('a\nb\n')).toBe('b');
  });
});
