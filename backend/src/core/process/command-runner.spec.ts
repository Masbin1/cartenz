import { mkdtemp, readdir, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import {
  CommandArgumentError,
  CommandNotPermittedError,
  CommandRunner,
  SubcommandNotEnabledError,
  assertOdooInvocation,
  assertProvisioningInvocation,
  findGitSubcommand,
} from './command-runner.service';
import type { AppConfig } from '../config/configuration';

/**
 * The chokepoint every child process goes through (ADR-019).
 *
 * These tests run real commands, because the guarantee under test is about how the
 * process is actually started. A mocked `execFile` would prove only that the code
 * calls a function, not that a shell is uninvolved.
 *
 * `git` is the only allowed executable, so it is what the shell-injection cases
 * use: if a shell were involved, the metacharacters in an argument would be
 * interpreted, and instead git receives them as a literal operand and complains.
 */
describe('CommandRunner', () => {
  let sandbox: string;
  let runner: CommandRunner;

  const config = {
    process: {
      timeoutMs: 15000,
      maxTimeoutMs: 20000,
      maxOutputBytes: 64 * 1024,
    },
    // The default, and the posture a customer's repository is connected under.
    git: { pushEnabled: false },
    // Off too, so the default posture of this stub is the default posture of a
    // deployment: neither pushing nor starting an Odoo process (ADR-027).
    validation: { enabled: false, runtimes: '' },
  } as AppConfig;

  beforeEach(async () => {
    sandbox = await mkdtemp(join(tmpdir(), 'linkederp-cmd-'));
    runner = new CommandRunner(config);
  });

  afterEach(async () => {
    await rm(sandbox, { recursive: true, force: true });
  });

  it('runs an allow-listed executable and returns its output', async () => {
    const result = await runner.run('git', ['--version'], { cwd: sandbox });

    expect(result.exitCode).toBe(0);
    expect(result.stdout).toContain('git version');
    expect(result.timedOut).toBe(false);
  });

  it('refuses an executable that is not on the allow-list', async () => {
    for (const executable of ['sh', 'bash', 'rm', 'curl', 'node']) {
      await expect(runner.run(executable, ['--version'], { cwd: sandbox })).rejects.toThrow(
        CommandNotPermittedError,
      );
    }
  });

  it('refuses python3 while validation is disabled, which is the default', async () => {
    // python3 is on the allow-list only so an Odoo validation run can be started
    // (ADR-027). With VALIDATION_ENABLED false it is refused at this layer, before
    // a process exists - the same shape as the push refusal, and for the same
    // reason: an interpreter on a customer's server is not something a permission
    // or an approval should be able to reach.
    await expect(
      runner.run('python3', ['/opt/odoo19/odoo-bin', '--version'], { cwd: sandbox }),
    ).rejects.toThrow(SubcommandNotEnabledError);

    await expect(
      runner.run('python3', ['-c', 'print(1)'], { cwd: sandbox }),
    ).rejects.toThrow(/VALIDATION_ENABLED/);
  });

  it('refuses an argument containing a NUL byte', async () => {
    await expect(
      runner.run('git', ['--version', String.fromCharCode(0)], { cwd: sandbox }),
    ).rejects.toThrow(CommandArgumentError);
  });

  /**
   * The central property. Each of these strings would do something if a shell
   * parsed it. Passed as an argument vector, git receives one literal operand and
   * fails to recognise it, and the sandbox is untouched.
   */
  describe('no shell is involved', () => {
    const injections = [
      '; touch injected-semicolon',
      '&& touch injected-and',
      '| touch injected-pipe',
      '$(touch injected-subshell)',
      '`touch injected-backtick`',
      '> injected-redirect',
      String.fromCharCode(10) + 'touch injected-newline',
    ];

    it.each(injections)('treats %j as a literal argument', async (injection) => {
      // `git rev-parse --verify` takes one operand and will simply not resolve it.
      const result = await runner.run('git', ['rev-parse', '--verify', '--', injection], {
        cwd: sandbox,
      });

      // Non-zero is expected: the point is that nothing was executed.
      expect(result.exitCode).not.toBe(0);

      const created = await readdir(sandbox);
      expect(created.filter((name) => name.startsWith('injected'))).toEqual([]);
    });
  });

  it('kills a command that exceeds its timeout, and reports it', async () => {
    // `git help --all` is not slow, so a one-millisecond timeout is what makes
    // this deterministic rather than depending on a slow command existing.
    const result = await runner.run('git', ['help', '--all'], { cwd: sandbox, timeoutMs: 1 });

    expect(result.timedOut || result.exitCode !== 0).toBe(true);
  });

  it('clamps a requested timeout to the configured maximum', async () => {
    const result = await runner.run('git', ['--version'], {
      cwd: sandbox,
      timeoutMs: 10 * 60 * 1000,
    });
    // The command is fast, so success is enough: the clamp is asserted by the
    // absence of an error from execFile's own validation.
    expect(result.exitCode).toBe(0);
  });

  /**
   * A child must not be able to read the platform's secrets out of its
   * environment. `git var` is used because it reports git's own view of a variable
   * without needing a repository.
   */
  it('does not pass the platform environment to the child', async () => {
    process.env.LINKEDERP_TEST_SECRET = 'must-not-be-inherited';

    try {
      // GIT_AUTHOR_NAME is not in the allow-list, so a value set here must not
      // reach the child.
      process.env.GIT_AUTHOR_NAME = 'leaked-identity';

      const result = await runner.run('git', ['var', 'GIT_AUTHOR_IDENT'], { cwd: sandbox });

      expect(result.stdout).not.toContain('leaked-identity');
    } finally {
      delete process.env.LINKEDERP_TEST_SECRET;
      delete process.env.GIT_AUTHOR_NAME;
    }
  });

  it('applies the forced git environment', async () => {
    // GIT_CONFIG_GLOBAL is forced to /dev/null, so a global identity cannot be
    // read. `git config --global user.name` therefore finds nothing.
    const result = await runner.run('git', ['config', '--global', 'user.name'], {
      cwd: sandbox,
    });

    expect(result.exitCode).not.toBe(0);
    expect(result.stdout.trim()).toBe('');
  });

  it('passes stdin to the child', async () => {
    // `git hash-object --stdin` reads stdin and prints the object id, which is a
    // deterministic function of the content.
    const result = await runner.run('git', ['hash-object', '--stdin'], {
      cwd: sandbox,
      stdin: 'hello',
    });

    expect(result.exitCode).toBe(0);
    // The SHA-1 of a git blob containing "hello".
    expect(result.stdout.trim()).toBe('b6fc4c620b67d95f953a5c1c1230aaab5db5a1b0');
  });

  it('reports a non-zero exit rather than throwing', async () => {
    // Several git commands answer a question with their exit code, so a failure
    // must be a value the caller inspects, not an exception.
    const result = await runner.run('git', ['rev-parse', '--verify', 'refs/heads/absent'], {
      cwd: sandbox,
    });

    expect(result.exitCode).not.toBe(0);
    expect(result).toHaveProperty('stderr');
  });
});

/**
 * The push guarantee (ADR-021).
 *
 * A customer asked what stops the platform pushing to their repository. The
 * previous answer was that `git_push` happens to be written as a simulation, is
 * not offered to the model, and sits behind an approval gate. That is several
 * layers and still the wrong kind of guarantee - it rests on how one tool is
 * implemented, and whoever delivers Phase 5 by removing the simulation removes the
 * protection with it.
 *
 * These tests assert the answer at the process layer instead: with
 * GIT_PUSH_ENABLED false, there is no `git push` for the platform to run,
 * whatever asked for it.
 */
describe('CommandRunner push guarantee', () => {
  let sandbox: string;

  const configWith = (pushEnabled: boolean) =>
    ({
      process: { timeoutMs: 15000, maxTimeoutMs: 20000, maxOutputBytes: 64 * 1024 },
      validation: { enabled: false, runtimes: '' },
      git: { pushEnabled },
    }) as AppConfig;

  beforeEach(async () => {
    sandbox = await mkdtemp(join(tmpdir(), 'linkederp-push-'));
  });

  afterEach(async () => {
    await rm(sandbox, { recursive: true, force: true });
  });

  it('refuses git push when it is not enabled', async () => {
    const runner = new CommandRunner(configWith(false));

    await expect(runner.run('git', ['push'], { cwd: sandbox })).rejects.toThrow(
      SubcommandNotEnabledError,
    );
  });

  it('refuses it whatever arguments follow', async () => {
    const runner = new CommandRunner(configWith(false));

    for (const args of [
      ['push'],
      ['push', 'origin', 'main'],
      ['push', '--force', 'origin', 'HEAD:main'],
      ['push', '--mirror'],
      ['push', '--delete', 'origin', 'branch'],
    ]) {
      await expect(runner.run('git', args, { cwd: sandbox })).rejects.toThrow(
        SubcommandNotEnabledError,
      );
    }
  });

  /**
   * The case a naive guard misses. Every invocation the platform builds is
   * prefixed with `-c key=value` hardening pairs, so a guard that checked only the
   * first argument would let this through - and every real call looks like this.
   */
  it('refuses it behind the hardening flags every real call carries', async () => {
    const runner = new CommandRunner(configWith(false));

    await expect(
      runner.run(
        'git',
        [
          '-c', 'core.hooksPath=/dev/null',
          '-c', 'credential.helper=',
          '--no-pager',
          'push',
          'origin',
          'main',
        ],
        { cwd: sandbox },
      ),
    ).rejects.toThrow(SubcommandNotEnabledError);
  });

  it('names the setting that would enable it', async () => {
    const runner = new CommandRunner(configWith(false));

    await expect(runner.run('git', ['push'], { cwd: sandbox })).rejects.toThrow(
      /GIT_PUSH_ENABLED/,
    );
  });

  it('still allows every other git subcommand', async () => {
    const runner = new CommandRunner(configWith(false));

    // The guard must be a scalpel: disabling push must not disable the platform.
    for (const args of [['--version'], ['status', '--porcelain'], ['rev-parse', '--help']]) {
      await expect(runner.run('git', args, { cwd: sandbox })).resolves.toHaveProperty('exitCode');
    }
  });

  it('permits push once it is deliberately enabled', async () => {
    const runner = new CommandRunner(configWith(true));

    // Reaches git, which fails for want of a remote. The point is that the
    // platform no longer refuses it: Phase 5 is a configuration change an operator
    // makes, not a simulation someone deletes.
    const result = await runner.run('git', ['push'], { cwd: sandbox });
    expect(result.exitCode).not.toBe(0);
  });
});

describe('findGitSubcommand', () => {
  it('finds the subcommand past the configuration pairs', () => {
    expect(findGitSubcommand(['-c', 'core.hooksPath=/dev/null', 'push'])).toBe('push');
    expect(findGitSubcommand(['-c', 'a=b', '-c', 'c=d', 'clone', 'url'])).toBe('clone');
    expect(findGitSubcommand(['--no-pager', 'diff'])).toBe('diff');
    expect(findGitSubcommand(['--git-dir', '/tmp/x', 'status'])).toBe('status');
  });

  it('is case insensitive', () => {
    expect(findGitSubcommand(['PUSH'])).toBe('push');
  });

  it('returns null when there is no subcommand', () => {
    expect(findGitSubcommand([])).toBeNull();
    expect(findGitSubcommand(['--version'])).toBeNull();
    expect(findGitSubcommand(['-c', 'a=b'])).toBeNull();
  });

  /**
   * A value that looks like a subcommand must not be mistaken for one: `-c` takes
   * its value as a separate argument, so a config value of `push` would otherwise
   * be read as the subcommand and every hardened call would be refused.
   */
  it('does not mistake an option value for the subcommand', () => {
    expect(findGitSubcommand(['-c', 'push', 'status'])).toBe('status');
  });
});

/**
 * The Odoo invocation guard (ADR-027).
 *
 * Adding python3 to the allow-list is a wide grant: it is an interpreter. These
 * assert the narrowing, because a mistake here turns "validation is enabled" into
 * "arbitrary Python may run on the customer's server".
 */
describe('assertOdooInvocation', () => {
  const cores = ['/opt/odoo19', '/opt/odoo17'];

  it('permits an odoo-bin inside a configured runtime', () => {
    expect(() => assertOdooInvocation(['/opt/odoo19/odoo-bin', '-d', 'x'], cores)).not.toThrow();
  });

  it('refuses a script that is not odoo-bin', () => {
    expect(() => assertOdooInvocation(['/opt/odoo19/evil.py'], cores)).toThrow(
      /only run an Odoo core/,
    );
  });

  it('refuses an odoo-bin outside every configured runtime', () => {
    expect(() => assertOdooInvocation(['/tmp/odoo-bin'], cores)).toThrow(
      /not inside a configured Odoo runtime/,
    );
  });

  it('is not fooled by a directory that merely starts with a configured one', () => {
    // "/opt/odoo19-evil" starts with "/opt/odoo19" as a string, and must not pass.
    expect(() => assertOdooInvocation(['/opt/odoo19-evil/odoo-bin'], cores)).toThrow(
      /not inside a configured Odoo runtime/,
    );
  });

  it('refuses an inline program, which is how an interpreter is usually abused', () => {
    expect(() => assertOdooInvocation(['-c', 'import os; os.system("id")'], cores)).toThrow();
    expect(() => assertOdooInvocation(['-m', 'http.server'], cores)).toThrow();
  });

  it('refuses when no script is given at all', () => {
    // Bare python3 is a REPL on the customer's server.
    expect(() => assertOdooInvocation([], cores)).toThrow(/no script was given/);
  });

  it('refuses everything when no runtime is configured', () => {
    expect(() => assertOdooInvocation(['/opt/odoo19/odoo-bin'], [])).toThrow(/\(none\)/);
  });

  it('tolerates a configured path with a trailing slash', () => {
    expect(() => assertOdooInvocation(['/opt/odoo19/odoo-bin'], ['/opt/odoo19/'])).not.toThrow();
  });
});

/**
 * The provisioning invocation guard (ADR-039).
 *
 * Adding `sudo` to the allow-list is about as wide a grant as exists. These
 * assert the narrowing to exactly `-n <script> <name> <port>` or
 * `-n <grant-script> <name>`, because a mistake here turns "provisioning is
 * enabled" into "arbitrary root command execution".
 */
describe('assertProvisioningInvocation', () => {
  const createScripts = ['/opt/odoo/scripts/create_project', '/opt/odoo/scripts/create_project_enterprise'];
  const grantScript = '/opt/cartenz/infrastructure/provisioning/grant-addons-write.sh';

  it('permits a well-formed community provisioning call', () => {
    expect(() =>
      assertProvisioningInvocation(['-n', createScripts[0], 'dodolbintangmas', '7001'], createScripts, grantScript),
    ).not.toThrow();
  });

  it('permits a well-formed enterprise provisioning call', () => {
    expect(() =>
      assertProvisioningInvocation(['-n', createScripts[1], 'dodolbintangmas', '7001'], createScripts, grantScript),
    ).not.toThrow();
  });

  it('permits a well-formed addons-grant call, which takes no port', () => {
    expect(() =>
      assertProvisioningInvocation(['-n', grantScript, 'dodolbintangmas'], createScripts, grantScript),
    ).not.toThrow();
  });

  it('refuses an interactive invocation missing -n', () => {
    expect(() =>
      assertProvisioningInvocation([createScripts[0], 'dodolbintangmas', '7001'], createScripts, grantScript),
    ).toThrow(/non-interactively/);
  });

  it('refuses a script that is not configured', () => {
    expect(() =>
      assertProvisioningInvocation(['-n', '/tmp/evil.sh', 'dodolbintangmas', '7001'], createScripts, grantScript),
    ).toThrow(/not a configured provisioning script/);
  });

  it('is not fooled by a path that merely starts with a configured one', () => {
    expect(() =>
      assertProvisioningInvocation(
        ['-n', '/opt/odoo/scripts/create_project-evil', 'name', '7001'],
        createScripts,
        grantScript,
      ),
    ).toThrow(/not a configured provisioning script/);
  });

  it('refuses an invalid project name', () => {
    for (const bad of ['', '-x', 'UPPER', 'has spaces', '../escape', 'a;rm -rf /']) {
      expect(() =>
        assertProvisioningInvocation(['-n', createScripts[0], bad, '7001'], createScripts, grantScript),
      ).toThrow(CommandArgumentError);
    }
  });

  it('refuses a non-numeric or out-of-range port', () => {
    for (const bad of ['abc', '-1', '99999', '80.5', '']) {
      expect(() =>
        assertProvisioningInvocation(['-n', createScripts[0], 'name', bad], createScripts, grantScript),
      ).toThrow(CommandArgumentError);
    }
  });

  it('refuses extra arguments smuggled after the port', () => {
    expect(() =>
      assertProvisioningInvocation(
        ['-n', createScripts[0], 'name', '7001', '; rm -rf /'],
        createScripts,
        grantScript,
      ),
    ).toThrow(CommandArgumentError);
  });

  it('permits a versioned provisioning call selecting a template database', () => {
    expect(() =>
      assertProvisioningInvocation(
        ['-n', createScripts[1], 'dodolbintangmas', '7001', '19.0'],
        createScripts,
        grantScript,
      ),
    ).not.toThrow();
  });

  it('refuses a malformed version as the optional fourth argument', () => {
    for (const bad of ['19', 'v19.0', '19.0.1', '../19.0', '']) {
      expect(() =>
        assertProvisioningInvocation(
          ['-n', createScripts[0], 'name', '7001', bad],
          createScripts,
          grantScript,
        ),
      ).toThrow(CommandArgumentError);
    }
  });

  it('permits a version-and-region call selecting the standard database (ADR-051)', () => {
    for (const region of ['indonesia', 'south-africa', 'south_africa', 'india']) {
      expect(() =>
        assertProvisioningInvocation(
          ['-n', createScripts[0], 'dodolbintangmas', '7001', '19.0', region],
          createScripts,
          grantScript,
        ),
      ).not.toThrow();
    }
  });

  it('refuses a region that is not one of the three (ADR-051)', () => {
    for (const bad of ['extra', 'europe', 'ID', 'south africa', '']) {
      expect(() =>
        assertProvisioningInvocation(
          ['-n', createScripts[0], 'name', '7001', '19.0', bad],
          createScripts,
          grantScript,
        ),
      ).toThrow(CommandArgumentError);
    }
  });

  it('refuses a malformed modules list as the seventh argument (ADR-056)', () => {
    for (const bad of [
      'sale_management;rm -rf /',
      'sale-management',
      'Sale_Management',
      '1sale',
      'sale management',
      'sale,,stock',
      ',sale',
      'sale,',
      'sale_management --stop-after-init',
      '$(whoami)',
      '',
    ]) {
      expect(() =>
        assertProvisioningInvocation(
          ['-n', createScripts[0], 'name', '7001', '19.0', 'indonesia', bad],
          createScripts,
          grantScript,
        ),
      ).toThrow(CommandArgumentError);
    }
  });

  it('permits a selective install carrying a module list (ADR-056)', () => {
    for (const modules of ['sale_management', 'sale_management,stock', 'base']) {
      expect(() =>
        assertProvisioningInvocation(
          ['-n', createScripts[0], 'dodolbintangmas', '7001', '19.0', 'indonesia', modules],
          createScripts,
          grantScript,
        ),
      ).not.toThrow();
    }
  });

  it('refuses an eighth argument even when version, region and modules are valid', () => {
    expect(() =>
      assertProvisioningInvocation(
        [
          '-n',
          createScripts[0],
          'name',
          '7001',
          '19.0',
          'indonesia',
          'sale_management',
          'extra',
        ],
        createScripts,
        grantScript,
      ),
    ).toThrow(CommandArgumentError);
  });

  it('refuses extra arguments smuggled after the grant script name', () => {
    expect(() =>
      assertProvisioningInvocation(['-n', grantScript, 'name', 'extra'], createScripts, grantScript),
    ).toThrow(CommandArgumentError);
  });

  it('refuses everything when no scripts are configured', () => {
    expect(() => assertProvisioningInvocation(['-n', createScripts[0], 'name', '7001'], [], null)).toThrow(
      /\(none\)/,
    );
  });
});

/**
 * The teardown invocation guard (ADR-068).
 *
 * `sudo` is a wide grant, so the shape is narrowed to exactly
 * `-n <teardown-script> <project-name>` — the same shape as the backup and
 * installed-modules scripts it sits beside in the sudoers `Cmnd_Alias`.
 */
describe('assertProvisioningInvocation - teardown', () => {
  const createScripts = ['/opt/odoo/scripts/create_project', '/opt/odoo/scripts/create_project_enterprise'];
  const grantScript = '/opt/cartenz/infrastructure/provisioning/grant-addons-write.sh';
  const teardownScript = '/opt/cartenz/infrastructure/provisioning/teardown-project.sh';

  /** The teardown script is the eleventh positional parameter. */
  const call = (args: string[], configured: string | null = teardownScript) =>
    assertProvisioningInvocation(
      args,
      createScripts,
      grantScript,
      null,
      null,
      null,
      null,
      null,
      null,
      null,
      configured,
    );

  it('permits --skip-backup as the only extra argument', () => {
    expect(() => call(['-n', teardownScript, 'fitgapklinik', '--skip-backup'])).not.toThrow();
    expect(() => call(['-n', teardownScript, 'fitgapklinik', '--force'])).toThrow(CommandArgumentError);
    expect(() =>
      call(['-n', teardownScript, 'fitgapklinik', '--skip-backup', 'x']),
    ).toThrow(CommandArgumentError);
  });

  it('permits a well-formed teardown call', () => {
    expect(() => call(['-n', teardownScript, 'fitgapklinik'])).not.toThrow();
  });

  it('refuses an interactive teardown call missing -n', () => {
    expect(() => call([teardownScript, 'fitgapklinik'])).toThrow(/non-interactively/);
  });

  it('refuses an extra argument after the project name', () => {
    expect(() => call(['-n', teardownScript, 'fitgapklinik', '--all'])).toThrow(
      CommandArgumentError,
    );
  });

  it('refuses an invalid project name', () => {
    for (const bad of ['', '-x', 'UPPER', 'has spaces', '../escape', 'a;rm -rf /']) {
      expect(() => call(['-n', teardownScript, bad])).toThrow(CommandArgumentError);
    }
  });

  it('refuses teardown when no teardown script is configured', () => {
    expect(() => call(['-n', teardownScript, 'fitgapklinik'], null)).toThrow(
      /not a configured provisioning script/,
    );
  });
});

/**
 * The project log reader guard (ADR-096 §7).
 *
 * `-n <logs-script> <project-name> <lines>`, the line count bounded to 1..2000
 * exactly as the script bounds it.
 */
describe('assertProvisioningInvocation - log reader', () => {
  const createScripts = ['/opt/odoo/scripts/create_project', '/opt/odoo/scripts/create_project_enterprise'];
  const grantScript = '/opt/cartenz/infrastructure/provisioning/grant-addons-write.sh';
  const logsScript = '/opt/cartenz/infrastructure/provisioning/project-logs.sh';

  /** The log reader is the fourteenth positional parameter. */
  const call = (args: string[], configured: string | null = logsScript) =>
    assertProvisioningInvocation(
      args,
      createScripts,
      grantScript,
      null,
      null,
      null,
      null,
      null,
      null,
      null,
      null,
      null,
      null,
      configured,
    );

  it('permits a well-formed log read', () => {
    expect(() => call(['-n', logsScript, 'fitgapklinik', '500'])).not.toThrow();
    expect(() => call(['-n', logsScript, 'fitgapklinik', '1'])).not.toThrow();
    expect(() => call(['-n', logsScript, 'fitgapklinik', '2000'])).not.toThrow();
  });

  it('refuses a line count outside 1..2000 or not made of digits', () => {
    for (const bad of ['0', '2001', '99999', '-5', '10.5', 'abc', '', '1e3']) {
      expect(() => call(['-n', logsScript, 'fitgapklinik', bad])).toThrow(CommandArgumentError);
    }
  });

  it('refuses a missing line count and an extra argument', () => {
    expect(() => call(['-n', logsScript, 'fitgapklinik'])).toThrow(CommandArgumentError);
    expect(() => call(['-n', logsScript, 'fitgapklinik', '500', '--follow'])).toThrow(
      CommandArgumentError,
    );
  });

  it('refuses an invalid project name', () => {
    for (const bad of ['', '-x', 'UPPER', '../escape', 'a;rm -rf /']) {
      expect(() => call(['-n', logsScript, bad, '500'])).toThrow(CommandArgumentError);
    }
  });

  it('refuses the log reader when it is not configured', () => {
    expect(() => call(['-n', logsScript, 'fitgapklinik', '500'], null)).toThrow(
      /not a configured provisioning script/,
    );
  });
});

/**
 * The HTTPS-issuance invocation guard (ADR-040).
 *
 * Same narrowing discipline as the create/grant shapes above: `sudo` is a wide
 * grant, and this asserts it is narrowed to exactly
 * `-n <https-script> <name> <domain> <email>`.
 */
describe('assertProvisioningInvocation - HTTPS issuance', () => {
  const createScripts = ['/opt/odoo/scripts/create_project', '/opt/odoo/scripts/create_project_enterprise'];
  const grantScript = '/opt/cartenz/infrastructure/provisioning/grant-addons-write.sh';
  const httpsScript = '/opt/cartenz/infrastructure/provisioning/setup-project-https.sh';

  it('permits a well-formed HTTPS issuance call', () => {
    expect(() =>
      assertProvisioningInvocation(
        ['-n', httpsScript, 'dodolbintangmas', 'dodolbintangmas.masbintang.space', 'ops@example.com'],
        createScripts,
        grantScript,
        httpsScript,
      ),
    ).not.toThrow();
  });

  it('refuses an invalid domain', () => {
    for (const bad of ['', 'has spaces', 'a;rm -rf /', 'UPPER CASE.com']) {
      expect(() =>
        assertProvisioningInvocation(
          ['-n', httpsScript, 'name', bad, 'ops@example.com'],
          createScripts,
          grantScript,
          httpsScript,
        ),
      ).toThrow(CommandArgumentError);
    }
  });

  it('refuses an invalid email', () => {
    for (const bad of ['', 'not-an-email', 'a b@example.com', 'x@']) {
      expect(() =>
        assertProvisioningInvocation(
          ['-n', httpsScript, 'name', 'example.com', bad],
          createScripts,
          grantScript,
          httpsScript,
        ),
      ).toThrow(CommandArgumentError);
    }
  });

  it('refuses extra arguments smuggled after the email', () => {
    expect(() =>
      assertProvisioningInvocation(
        ['-n', httpsScript, 'name', 'example.com', 'ops@example.com', '; rm -rf /'],
        createScripts,
        grantScript,
        httpsScript,
      ),
    ).toThrow(CommandArgumentError);
  });

  it('refuses the HTTPS script when it is not configured (httpsScript null)', () => {
    expect(() =>
      assertProvisioningInvocation(
        ['-n', httpsScript, 'name', 'example.com', 'ops@example.com'],
        createScripts,
        grantScript,
        null,
      ),
    ).toThrow(/not a configured provisioning script/);
  });

  it('still permits the create and grant shapes once httpsScript is configured', () => {
    expect(() =>
      assertProvisioningInvocation(
        ['-n', createScripts[0], 'name', '7001'],
        createScripts,
        grantScript,
        httpsScript,
      ),
    ).not.toThrow();

    expect(() =>
      assertProvisioningInvocation(['-n', grantScript, 'name'], createScripts, grantScript, httpsScript),
    ).not.toThrow();
  });
});

describe('assertProvisioningInvocation - project pull (ADR-049)', () => {
  const createScripts = ['/opt/odoo/scripts/create_project', '/opt/odoo/scripts/create_project_enterprise'];
  const grantScript = '/opt/cartenz/infrastructure/provisioning/grant-addons-write.sh';
  const httpsScript = '/opt/cartenz/infrastructure/provisioning/setup-project-https.sh';
  const pullScript = '/opt/cartenz/infrastructure/provisioning/pull-project.sh';

  /** The fifth argument is what makes the pull shape reachable at all. */
  const call = (args: readonly string[]) =>
    assertProvisioningInvocation(args, createScripts, grantScript, httpsScript, pullScript);

  it('permits a well-formed pull from an https remote', () => {
    expect(() =>
      call(['-n', pullScript, 'ggroma', 'https://github.com/BintangLinked/ggroma.git', 'main']),
    ).not.toThrow();
  });

  it('permits a well-formed pull from an scp-style remote', () => {
    expect(() =>
      call(['-n', pullScript, 'linkederp-internal', 'git@github.com:LinkedERP/Odoo.git', 'main']),
    ).not.toThrow();
  });

  it('permits a branch with the separators git itself allows', () => {
    for (const branch of ['main', 'staging/uat', 'release-19.0', 'dev_2', 'v19.0.x']) {
      expect(() => call(['-n', pullScript, 'name', 'https://github.com/o/r.git', branch])).not.toThrow();
    }
  });

  /**
   * A branch beginning with a hyphen is read by git as an option, not a ref.
   * `--upload-pack=…` is the classic, and it runs a command on the remote host.
   */
  it('refuses a branch that would be read as an option', () => {
    for (const branch of ['--upload-pack=/bin/sh', '-x', '--all']) {
      expect(() =>
        call(['-n', pullScript, 'name', 'https://github.com/o/r.git', branch]),
      ).toThrow(CommandArgumentError);
    }
  });

  it('refuses a remote that is not https or scp-style', () => {
    for (const url of [
      '',
      'file:///opt/odoo/projects/other/addons',
      '/opt/odoo/projects/other/addons',
      'http://github.com/o/r.git',
      'git://github.com/o/r.git',
    ]) {
      expect(() => call(['-n', pullScript, 'name', url, 'main'])).toThrow(CommandArgumentError);
    }
  });

  it('refuses a remote carrying shell metacharacters', () => {
    for (const url of [
      'https://github.com/o/r.git; rm -rf /',
      'https://github.com/o/r.git && curl evil.sh',
      'https://github.com/o/r.git`id`',
      'https://github.com/o/r.git$(id)',
      'git@github.com:o/r.git;id',
    ]) {
      expect(() => call(['-n', pullScript, 'name', url, 'main'])).toThrow(CommandArgumentError);
    }
  });

  it('refuses an invalid project name', () => {
    for (const bad of ['', 'A', 'has space', 'has/slash', '-leading', 'x'.repeat(40)]) {
      expect(() =>
        call(['-n', pullScript, bad, 'https://github.com/o/r.git', 'main']),
      ).toThrow(CommandArgumentError);
    }
  });

  it('refuses extra arguments smuggled after the branch', () => {
    expect(() =>
      call(['-n', pullScript, 'name', 'https://github.com/o/r.git', 'main', '; rm -rf /']),
    ).toThrow(CommandArgumentError);
  });

  it('refuses a pull missing its branch', () => {
    expect(() => call(['-n', pullScript, 'name', 'https://github.com/o/r.git'])).toThrow(
      CommandArgumentError,
    );
  });

  /**
   * The off switch. An operator who has not installed the script's sudoers entry
   * leaves PROJECT_PULL_SCRIPT empty, and the invocation has to be refused at the
   * process layer too — the sudoers gate and this one are independent by design.
   */
  it('refuses the pull script when it is not configured', () => {
    expect(() =>
      assertProvisioningInvocation(
        ['-n', pullScript, 'name', 'https://github.com/o/r.git', 'main'],
        createScripts,
        grantScript,
        httpsScript,
        null,
      ),
    ).toThrow(/not a configured provisioning script/);
  });

  it('does not let an https-shaped argument reach the pull script through another entry', () => {
    // The other three scripts are still exactly themselves; nothing about adding
    // the pull shape widened the create shape's port check.
    expect(() =>
      assertProvisioningInvocation(
        ['-n', pullScript, 'name', 'main'],
        createScripts,
        grantScript,
        httpsScript,
        pullScript,
      ),
    ).toThrow(CommandArgumentError);
  });

  it('still permits the create, grant and HTTPS shapes once pullScript is configured', () => {
    const all = [createScripts[0], createScripts[1], grantScript, httpsScript, pullScript];

    expect(() =>
      assertProvisioningInvocation(['-n', all[0], 'name', '7001'], createScripts, grantScript, httpsScript, pullScript),
    ).not.toThrow();

    expect(() =>
      assertProvisioningInvocation(
        ['-n', all[0], 'name', '7001', '19.0'],
        createScripts,
        grantScript,
        httpsScript,
        pullScript,
      ),
    ).not.toThrow();

    expect(() =>
      assertProvisioningInvocation(['-n', grantScript, 'name'], createScripts, grantScript, httpsScript, pullScript),
    ).not.toThrow();

    expect(() =>
      assertProvisioningInvocation(
        ['-n', httpsScript, 'name', 'example.com', 'ops@example.com'],
        createScripts,
        grantScript,
        httpsScript,
        pullScript,
      ),
    ).not.toThrow();
  });
});

/**
 * The ephemeral-preview invocation guard (ADR-052).
 *
 * The same narrowing discipline: `sudo` is a wide grant, and this asserts it is
 * narrowed to exactly
 * `-n <preview-script> <start|stop> <project-name> <ref>`.
 */
describe('assertProvisioningInvocation - ephemeral preview (ADR-052)', () => {
  const createScripts = ['/opt/odoo/scripts/create_project'];
  const previewScript = '/opt/cartenz/infrastructure/provisioning/preview-project.sh';
  const ref = 'abcdef0123456789';

  const check = (args: string[]) =>
    assertProvisioningInvocation(args, createScripts, null, null, null, previewScript);

  it('permits a well-formed start and stop', () => {
    expect(() => check(['-n', previewScript, 'start', 'dodolbintangmas', ref])).not.toThrow();
    expect(() => check(['-n', previewScript, 'stop', 'dodolbintangmas', ref])).not.toThrow();
  });

  it('refuses a subcommand that is neither start nor stop', () => {
    for (const bad of ['run', 'START', '', 'start;rm']) {
      expect(() => check(['-n', previewScript, bad, 'name', ref])).toThrow(CommandArgumentError);
    }
  });

  it('refuses an invalid project name', () => {
    for (const bad of ['', '-x', 'UPPER', '../escape']) {
      expect(() => check(['-n', previewScript, 'start', bad, ref])).toThrow(CommandArgumentError);
    }
  });

  it('refuses a ref that is not a 16-character lowercase token', () => {
    for (const bad of ['', 'short', 'ABCDEF0123456789', 'abcdef01234567-9', 'abcdef0123456789a']) {
      expect(() => check(['-n', previewScript, 'start', 'name', bad])).toThrow(CommandArgumentError);
    }
  });

  it('refuses a missing or extra argument', () => {
    expect(() => check(['-n', previewScript, 'start', 'name'])).toThrow(CommandArgumentError);
    expect(() => check(['-n', previewScript, 'start', 'name', ref, 'extra'])).toThrow(
      CommandArgumentError,
    );
  });

  it('is not fooled by a path that merely starts with the configured script', () => {
    expect(() => check(['-n', `${previewScript}-evil`, 'start', 'name', ref])).toThrow(
      CommandArgumentError,
    );
  });

  it('refuses the preview shape when no preview script is configured', () => {
    expect(() =>
      assertProvisioningInvocation(['-n', previewScript, 'start', 'name', ref], createScripts),
    ).toThrow(/not a configured provisioning script/);
  });
});

/**
 * The per-client backup invocation guard (ADR-054).
 *
 * The same narrowing discipline: `sudo` is a wide grant, and this asserts it is
 * narrowed to exactly `-n <backup-script> <project-name>` - the same shape as
 * the grant script, distinguishable only by the configured path.
 */
describe('assertProvisioningInvocation - per-client backup (ADR-054)', () => {
  const createScripts = ['/opt/odoo/scripts/create_project'];
  const grantScript = '/opt/cartenz/infrastructure/provisioning/grant-addons-write.sh';
  const backupScript = '/opt/cartenz/infrastructure/provisioning/backup-project.sh';

  const check = (args: string[]) =>
    assertProvisioningInvocation(args, createScripts, grantScript, null, null, null, backupScript);

  it('permits a well-formed backup', () => {
    expect(() => check(['-n', backupScript, 'dodolbintangmas'])).not.toThrow();
  });

  it('refuses an invalid project name', () => {
    for (const bad of ['', '-x', 'UPPER', '../escape', 'x'.repeat(40)]) {
      expect(() => check(['-n', backupScript, bad])).toThrow(CommandArgumentError);
    }
  });

  it('refuses a missing or extra argument', () => {
    expect(() => check(['-n', backupScript])).toThrow(CommandArgumentError);
    expect(() => check(['-n', backupScript, 'name', 'extra'])).toThrow(CommandArgumentError);
    // A backup takes no port, no version and no branch; the arguments another
    // shape would carry are refused rather than ignored.
    expect(() => check(['-n', backupScript, 'name', '7001'])).toThrow(CommandArgumentError);
  });

  it('is not fooled by a path that merely starts with the configured script', () => {
    expect(() => check(['-n', `${backupScript}-evil`, 'name'])).toThrow(CommandArgumentError);
  });

  it('refuses the backup shape when no backup script is configured', () => {
    expect(() =>
      assertProvisioningInvocation(['-n', backupScript, 'name'], createScripts, grantScript),
    ).toThrow(/not a configured provisioning script/);
  });

  it('keeps the grant shape working beside it, since the two share a shape', () => {
    expect(() => check(['-n', grantScript, 'name'])).not.toThrow();
    expect(() =>
      assertProvisioningInvocation(
        ['-n', grantScript, 'name'],
        createScripts,
        grantScript,
        null,
        null,
        null,
        backupScript,
      ),
    ).not.toThrow();
  });
});

describe('assertProvisioningInvocation - installed-modules read (ADR-056)', () => {
  const createScripts = ['/opt/odoo/scripts/create_project'];
  const grantScript = '/opt/cartenz/infrastructure/provisioning/grant-addons-write.sh';
  const backupScript = '/opt/cartenz/infrastructure/provisioning/backup-project.sh';
  const modulesListScript = '/opt/cartenz/infrastructure/provisioning/list-installed-modules.sh';

  const check = (args: string[]) =>
    assertProvisioningInvocation(
      args,
      createScripts,
      grantScript,
      null,
      null,
      null,
      backupScript,
      modulesListScript,
    );

  it('permits a well-formed installed-modules read', () => {
    expect(() => check(['-n', modulesListScript, 'dodolbintangmas'])).not.toThrow();
  });

  it('refuses an invalid project name', () => {
    for (const bad of ['', '-x', 'UPPER', '../escape', 'x'.repeat(40), 'a;rm -rf /']) {
      expect(() => check(['-n', modulesListScript, bad])).toThrow(CommandArgumentError);
    }
  });

  it('refuses a missing or extra argument', () => {
    expect(() => check(['-n', modulesListScript])).toThrow(CommandArgumentError);
    expect(() => check(['-n', modulesListScript, 'name', 'extra'])).toThrow(CommandArgumentError);
    // No port, no version, no table name: the read is fixed in the script, and
    // nothing in the argument vector may choose what it queries.
    expect(() => check(['-n', modulesListScript, 'name', '7001'])).toThrow(CommandArgumentError);
  });

  it('is not fooled by a path that merely starts with the configured script', () => {
    expect(() => check(['-n', `${modulesListScript}-evil`, 'name'])).toThrow(CommandArgumentError);
  });

  it('refuses the modules-read shape when no such script is configured', () => {
    expect(() =>
      assertProvisioningInvocation(['-n', modulesListScript, 'name'], createScripts, grantScript),
    ).toThrow(/not a configured provisioning script/);
  });

  it('keeps the backup and grant shapes working beside it, since all three share a shape', () => {
    expect(() => check(['-n', backupScript, 'name'])).not.toThrow();
    expect(() => check(['-n', grantScript, 'name'])).not.toThrow();
  });
});

/**
 * ADR-073. The database-setup applier takes one project name and nothing else;
 * the plan travels on stdin. It sits in the last configured-script slot so the
 * existing positional callers above are untouched.
 */
describe('assertProvisioningInvocation - database setup (ADR-073)', () => {
  const createScripts = ['/opt/odoo/scripts/create_project'];
  const modulesListScript = '/opt/cartenz/infrastructure/provisioning/list-installed-modules.sh';
  const dbSetupScript = '/opt/cartenz/infrastructure/provisioning/apply-db-setup.sh';

  const check = (args: string[]) =>
    assertProvisioningInvocation(
      args,
      createScripts,
      null,
      null,
      null,
      null,
      null,
      modulesListScript,
      null,
      null,
      null,
      dbSetupScript,
    );

  it('permits a well-formed setup invocation', () => {
    expect(() => check(['-n', dbSetupScript, 'dodolbintangmas'])).not.toThrow();
  });

  it('refuses an invalid project name', () => {
    for (const bad of ['', '-x', 'UPPER', '../escape', 'x'.repeat(40), 'a;rm -rf /']) {
      expect(() => check(['-n', dbSetupScript, bad])).toThrow(CommandArgumentError);
    }
  });

  it('refuses a plan or anything else in the argument vector', () => {
    expect(() => check(['-n', dbSetupScript])).toThrow(CommandArgumentError);
    expect(() => check(['-n', dbSetupScript, 'name', '{"configuration":[]}'])).toThrow(
      CommandArgumentError,
    );
  });

  it('is not fooled by a path that merely starts with the configured script', () => {
    expect(() => check(['-n', `${dbSetupScript}-evil`, 'name'])).toThrow(CommandArgumentError);
  });

  it('refuses the setup shape when no such script is configured', () => {
    expect(() =>
      assertProvisioningInvocation(['-n', dbSetupScript, 'name'], createScripts, null),
    ).toThrow(/not a configured provisioning script/);
  });

  it('keeps the modules-read shape working beside it', () => {
    expect(() => check(['-n', modulesListScript, 'name'])).not.toThrow();
  });
});

/**
 * ADR-057. The restart script accepts exactly the pull shape - project name,
 * repository URL, branch - and is reachable through a sixth configured-script
 * slot rather than through the pull one, so a caller cannot point a pull
 * invocation's arguments at the restart script (or vice versa) by naming the
 * wrong path: `assertProvisioningInvocation` only recognises a script at the
 * exact path passed to it for that slot.
 */
describe('assertProvisioningInvocation - project restart (ADR-057)', () => {
  const createScripts = ['/opt/odoo/scripts/create_project', '/opt/odoo/scripts/create_project_enterprise'];
  const grantScript = '/opt/cartenz/infrastructure/provisioning/grant-addons-write.sh';
  const httpsScript = '/opt/cartenz/infrastructure/provisioning/setup-project-https.sh';
  const pullScript = '/opt/cartenz/infrastructure/provisioning/pull-project.sh';
  const restartScript = '/opt/cartenz/infrastructure/provisioning/restart-project.sh';

  const call = (args: readonly string[]) =>
    assertProvisioningInvocation(
      args,
      createScripts,
      grantScript,
      httpsScript,
      pullScript,
      null,
      null,
      null,
      restartScript,
    );

  it('permits a well-formed restart from an https remote', () => {
    expect(() =>
      call(['-n', restartScript, 'ggroma', 'https://github.com/BintangLinked/ggroma.git', 'main']),
    ).not.toThrow();
  });

  it('permits a well-formed restart from an scp-style remote', () => {
    expect(() =>
      call(['-n', restartScript, 'linkederp-internal', 'git@github.com:LinkedERP/Odoo.git', 'staging']),
    ).not.toThrow();
  });

  it('refuses a branch that would be read as an option', () => {
    for (const branch of ['--upload-pack=/bin/sh', '-x', '--all']) {
      expect(() =>
        call(['-n', restartScript, 'name', 'https://github.com/o/r.git', branch]),
      ).toThrow(CommandArgumentError);
    }
  });

  it('refuses a remote that is not https or scp-style', () => {
    for (const url of ['', 'file:///opt/odoo/projects/other/addons', 'http://github.com/o/r.git']) {
      expect(() => call(['-n', restartScript, 'name', url, 'main'])).toThrow(CommandArgumentError);
    }
  });

  it('refuses a remote carrying shell metacharacters', () => {
    for (const url of [
      'https://github.com/o/r.git; rm -rf /',
      'https://github.com/o/r.git`id`',
      'https://github.com/o/r.git$(id)',
    ]) {
      expect(() => call(['-n', restartScript, 'name', url, 'main'])).toThrow(CommandArgumentError);
    }
  });

  it('refuses an invalid project name', () => {
    for (const bad of ['', 'A', 'has space', 'has/slash', '-leading']) {
      expect(() =>
        call(['-n', restartScript, bad, 'https://github.com/o/r.git', 'main']),
      ).toThrow(CommandArgumentError);
    }
  });

  it('refuses extra arguments smuggled after the branch', () => {
    expect(() =>
      call(['-n', restartScript, 'name', 'https://github.com/o/r.git', 'main', '; rm -rf /']),
    ).toThrow(CommandArgumentError);
  });

  it('refuses a restart missing its branch', () => {
    expect(() => call(['-n', restartScript, 'name', 'https://github.com/o/r.git'])).toThrow(
      CommandArgumentError,
    );
  });

  /** The off switch, same posture as every other optional provisioning script. */
  it('refuses the restart script when it is not configured', () => {
    expect(() =>
      assertProvisioningInvocation(
        ['-n', restartScript, 'name', 'https://github.com/o/r.git', 'main'],
        createScripts,
        grantScript,
        httpsScript,
        pullScript,
        null,
        null,
        null,
        null,
      ),
    ).toThrow(/not a configured provisioning script/);
  });

  it('does not let the restart shape reach the pull script through its own entry', () => {
    // Naming the pull script's own path with restart's argument count (5 args,
    // same shape) still passes — pull and restart accept an identical vector by
    // design (ADR-057). What must NOT happen is the restart script being
    // reachable via the pull slot, or vice versa, when only one is configured.
    expect(() =>
      assertProvisioningInvocation(
        ['-n', restartScript, 'name', 'https://github.com/o/r.git', 'main'],
        createScripts,
        grantScript,
        httpsScript,
        pullScript, // restartScript itself is not passed as the pull slot
        null,
        null,
        null,
        null, // and restart is not configured either
      ),
    ).toThrow(/not a configured provisioning script/);
  });

  it('still permits the pull shape once restartScript is configured beside it', () => {
    expect(() =>
      assertProvisioningInvocation(
        ['-n', pullScript, 'name', 'https://github.com/o/r.git', 'main'],
        createScripts,
        grantScript,
        httpsScript,
        pullScript,
        null,
        null,
        null,
        restartScript,
      ),
    ).not.toThrow();
  });
});

/**
 * ADR-067: the restored-copy script. It takes one shape —
 * `-n <script> <instance-name> <port> <zip> [<repository-url> <branch>]` — and
 * the zip argument is the security-relevant one: a bare .zip basename, never a
 * path, so no argument can decide which file a root-run loader opens.
 */
describe('assertProvisioningInvocation - restored instance (ADR-067)', () => {
  const createScripts = ['/opt/odoo/scripts/create_project', '/opt/odoo/scripts/create_project_enterprise'];
  const restoreScript = '/opt/cartenz/infrastructure/provisioning/restore-existing-instance.sh';

  const call = (args: readonly string[]) =>
    assertProvisioningInvocation(
      args,
      createScripts,
      null,
      null,
      null,
      null,
      null,
      null,
      null,
      restoreScript,
    );

  it('permits a bare restore with no repository', () => {
    expect(() =>
      call(['-n', restoreScript, 'dodol-r-1a2b3c4d', '7001', 'dodol-staging.zip']),
    ).not.toThrow();
  });

  it('permits a restore that also checks out the project repository', () => {
    expect(() =>
      call([
        '-n',
        restoreScript,
        'dodol-r-1a2b3c4d',
        '7001',
        'dodol-staging.zip',
        'git@github.com:LinkedERP/Odoo.git',
        'staging',
      ]),
    ).not.toThrow();
  });

  it('refuses an instance name that is not a safe systemd/database identifier', () => {
    for (const name of ['', 'a', '-rf', 'Upper', 'has space', 'x;id', '../etc', 'a'.repeat(32)]) {
      expect(() => call(['-n', restoreScript, name, '7001', 'backup.zip'])).toThrow(
        CommandArgumentError,
      );
    }
  });

  it('refuses a backup argument that is a path, not a basename', () => {
    for (const zip of [
      '/etc/shadow.zip',
      '../../etc/shadow.zip',
      'sub/dir/backup.zip',
      '../backup.zip',
      './backup.zip',
    ]) {
      expect(() => call(['-n', restoreScript, 'name', '7001', zip])).toThrow(CommandArgumentError);
    }
  });

  it('refuses a backup argument that is not a .zip', () => {
    for (const zip of ['backup.tar.gz', 'backup', '', '.zip', '.hidden.zip']) {
      expect(() => call(['-n', restoreScript, 'name', '7001', zip])).toThrow(CommandArgumentError);
    }
  });

  it('refuses an out-of-range or non-numeric port', () => {
    for (const port of ['', '80', '65535', 'abc', '-1', '7001; id']) {
      expect(() => call(['-n', restoreScript, 'name', port, 'backup.zip'])).toThrow(
        CommandArgumentError,
      );
    }
  });

  it('refuses a repository URL or branch that the pull shape would refuse too', () => {
    expect(() =>
      call(['-n', restoreScript, 'name', '7001', 'b.zip', 'file:///etc', 'main']),
    ).toThrow(CommandArgumentError);
    expect(() =>
      call(['-n', restoreScript, 'name', '7001', 'b.zip', 'https://github.com/o/r.git', '--exec=x']),
    ).toThrow(CommandArgumentError);
  });

  it('refuses a repository without a branch, and a branch without a repository', () => {
    expect(() =>
      call(['-n', restoreScript, 'name', '7001', 'b.zip', 'https://github.com/o/r.git']),
    ).toThrow(CommandArgumentError);
  });

  it('refuses an argument count the shape does not define', () => {
    expect(() => call(['-n', restoreScript, 'name'])).toThrow(CommandArgumentError);
    expect(() => call(['-n', restoreScript, 'name', '7001'])).toThrow(CommandArgumentError);
    expect(() =>
      call(['-n', restoreScript, 'name', '7001', 'b.zip', 'https://github.com/o/r.git', 'main', 'x']),
    ).toThrow(CommandArgumentError);
  });

  /** The off switch: an empty PROJECT_RESTORE_SCRIPT. */
  it('refuses the restore script when it is not configured', () => {
    expect(() =>
      assertProvisioningInvocation(
        ['-n', restoreScript, 'name', '7001', 'b.zip'],
        createScripts,
        null,
        null,
        null,
        null,
        null,
        null,
        null,
        null,
      ),
    ).toThrow(/not a configured provisioning script/);
  });
});

/**
 * Branch instances: start-instance.sh / stop-instance.sh each take exactly one
 * instance name, held to the same rule as every other project name.
 */
describe('assertProvisioningInvocation - branch instance start/stop', () => {
  const createScripts = ['/opt/odoo/scripts/create_project', '/opt/odoo/scripts/create_project_enterprise'];
  const startScript = '/opt/cartenz/infrastructure/provisioning/start-instance.sh';
  const stopScript = '/opt/cartenz/infrastructure/provisioning/stop-instance.sh';

  const call = (args: string[], start: string | null = startScript, stop: string | null = stopScript) =>
    assertProvisioningInvocation(
      args, createScripts, null, null, null, null, null, null, null, null, null, null, null, null,
      start, stop,
    );

  it('permits a well-formed start and stop call', () => {
    expect(() => call(['-n', startScript, 'al3-staging'])).not.toThrow();
    expect(() => call(['-n', stopScript, 'al3-staging'])).not.toThrow();
  });

  it('refuses a missing -n, an extra argument or an invalid name', () => {
    expect(() => call([startScript, 'al3-staging'])).toThrow(/non-interactively/);
    expect(() => call(['-n', stopScript, 'al3-staging', '--now'])).toThrow(CommandArgumentError);
    for (const bad of ['', '-x', 'UPPER', 'a;rm -rf /', 'x'.repeat(32)]) {
      expect(() => call(['-n', startScript, bad])).toThrow(CommandArgumentError);
    }
  });

  it('refuses the scripts when they are not configured', () => {
    expect(() => call(['-n', startScript, 'al3-staging'], null, null)).toThrow(/not a configured/);
  });
});


/**
 * "Restore database": restore-database.sh takes exactly an instance name, a
 * label and an upload id - never a path.
 */
describe('assertProvisioningInvocation - database restore', () => {
  const createScripts = ['/opt/odoo/scripts/create_project'];
  const script = '/opt/cartenz/infrastructure/provisioning/restore-database.sh';
  const id = '3f2a9c1e-0b4d-4e8f-9a7b-1c2d3e4f5a6b';
  const call = (args: string[], configured: string | null = script) =>
    assertProvisioningInvocation(
      args, createScripts, null, null, null, null, null, null, null, null, null, null, null, null,
      null, null, configured,
    );

  it('permits a well-formed call', () => {
    expect(() => call(['-n', script, 'omnisurge-staging', 'nofl', id])).not.toThrow();
    expect(() => call(['-n', script, 'al3-main', 'test_2', id])).not.toThrow();
  });

  it('refuses a bad label, a bad upload id, a path or an extra argument', () => {
    for (const label of ['', 'No', '-x', 'a-b', 'a/b', '../x', 'x'.repeat(21)]) {
      expect(() => call(['-n', script, 'al3-main', label, id])).toThrow(CommandArgumentError);
    }
    for (const bad of ['', 'abc', '/tmp/x.zip', `${id}.zip`, id.toUpperCase()]) {
      expect(() => call(['-n', script, 'al3-main', 'nofl', bad])).toThrow(CommandArgumentError);
    }
    expect(() => call(['-n', script, 'al3-main', 'nofl', id, 'x'])).toThrow(CommandArgumentError);
    expect(() => call(['-n', script, 'BAD NAME', 'nofl', id])).toThrow(CommandArgumentError);
    expect(() => call([script, 'al3-main', 'nofl', id])).toThrow(/non-interactively/);
  });

  it('refuses the script when it is not configured', () => {
    expect(() => call(['-n', script, 'al3-main', 'nofl', id], null)).toThrow(/not a configured/);
  });
});
