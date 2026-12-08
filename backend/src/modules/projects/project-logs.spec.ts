import { clampLines, parseLogOutput, PROJECT_LOG_MAX_LINES } from './project-logs.service';

describe('project log reader output (ADR-096 §7)', () => {
  it('parses the header and keeps the log lines verbatim', () => {
    const stdout = [
      'LOG_FILE=/opt/odoo/projects/acme/logs/odoo.log',
      'LOG_SIZE_BYTES=12345',
      'LOG_MODIFIED_AT=2026-12-08T03:00:00Z',
      '---',
      '2026-12-08 03:00:00,000 1 INFO acme odoo.modules.loading: loading 1 modules...',
      '  File "x.py", line 2',
      '',
      'KEY=value inside the log is not a header',
      '',
    ].join('\n');

    const result = parseLogOutput(stdout, false);

    expect(result.available).toBe(true);
    expect(result.sizeBytes).toBe(12345);
    expect(result.modifiedAt).toBe('2026-12-08T03:00:00Z');
    expect(result.lines).toEqual([
      '2026-12-08 03:00:00,000 1 INFO acme odoo.modules.loading: loading 1 modules...',
      '  File "x.py", line 2',
      '',
      'KEY=value inside the log is not a header',
    ]);
    expect(result.truncated).toBe(false);
  });

  it('returns no lines for an empty log', () => {
    const result = parseLogOutput('LOG_FILE=/x\nLOG_SIZE_BYTES=0\nLOG_MODIFIED_AT=t\n---\n', false);
    expect(result.lines).toEqual([]);
    expect(result.sizeBytes).toBe(0);
  });

  it('shows nothing when the separator is missing, rather than header lines', () => {
    const result = parseLogOutput('LOG_FILE=/x\nsomething unexpected\n', false);
    expect(result.lines).toEqual([]);
  });

  it('carries the output cap through', () => {
    expect(parseLogOutput('---\nline\n', true).truncated).toBe(true);
  });

  it('clamps the requested line count to 1..2000', () => {
    expect(clampLines(0)).toBe(1);
    expect(clampLines(-10)).toBe(1);
    expect(clampLines(250.7)).toBe(250);
    expect(clampLines(999999)).toBe(PROJECT_LOG_MAX_LINES);
    expect(clampLines(Number.NaN)).toBe(500);
  });
});
