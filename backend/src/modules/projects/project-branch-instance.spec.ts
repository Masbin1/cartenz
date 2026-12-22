import { deriveInstanceName, isValidBranchName } from './project-branch-instance.service';

const HOST_NAME_RULE = /^[a-z0-9][a-z0-9_-]{1,30}$/;

describe('deriveInstanceName', () => {
  it('joins the slugged project and branch when short enough', () => {
    expect(deriveInstanceName('AL3', 'Staging')).toBe('al3-staging');
    expect(deriveInstanceName('My Project', 'feature/JIRA-123')).toBe('my-project-feature-jira-123');
  });

  it('always satisfies the host scripts\' 31-character name rule', () => {
    const cases: Array<[string, string]> = [
      ['Omnisurge', 'staging-quote-builder'],
      ['A very long customer project name', 'feature/very-long-branch-name-here'],
      ['MAHA', 'staging-costing'],
      ['x', 'y'],
    ];
    for (const [project, branch] of cases) {
      expect(deriveInstanceName(project, branch)).toMatch(HOST_NAME_RULE);
    }
  });

  it('keeps two long branches with a shared prefix apart', () => {
    const a = deriveInstanceName('Omnisurge Odoo', 'feature/customer-portal-redesign-a');
    const b = deriveInstanceName('Omnisurge Odoo', 'feature/customer-portal-redesign-b');
    expect(a).not.toBe(b);
  });
});

describe('isValidBranchName', () => {
  it('accepts ordinary branch names', () => {
    for (const ok of ['main', 'Staging', 'Staging-V2', 'feature/JIRA-123', 'release_1.2']) {
      expect(isValidBranchName(ok)).toBe(true);
    }
  });

  it('refuses names git or the pull script would reject', () => {
    for (const bad of ['', '-x', '/x', 'x/', 'a..b', 'a b', 'a;b', 'x.lock', 'a//b']) {
      expect(isValidBranchName(bad)).toBe(false);
    }
  });
});

describe('deriveInstanceName - main instance', () => {
  it('names a project\'s own instance after its default branch', () => {
    expect(deriveInstanceName('AL3', 'main')).toBe('al3-main');
  });

  it('never contains "_", which the dbfilter ^<name>(_.*)?$ reserves for extra databases', () => {
    expect(deriveInstanceName('My_Project', 'feature_x')).not.toContain('_');
  });
});
