import { readFileSync } from 'fs';
import { join } from 'path';

/**
 * task_926528 and task_986962: an Odoo Online change plan carried a step
 * "present the numbers and wait for agreement before writing". The implementer
 * cannot pause for a chat reply, so it stopped with nothing written and the
 * task failed as "changed nothing". These assert the three guards against that
 * (source-pattern convention: the paths need a live model).
 */
describe('Odoo Online: no second confirmation inside an approved plan', () => {
  const planner = readFileSync(join(__dirname, 'model-agent-planner.ts'), 'utf8');
  const loop = readFileSync(join(__dirname, 'model-implementation-loop.ts'), 'utf8');
  const workflow = readFileSync(join(__dirname, 'agent-workflow.ts'), 'utf8');

  it('tells the planner the plan approval is the only approval', () => {
    const instruction = planner.slice(planner.indexOf('function buildOdooOnlinePlanningInstruction'));
    expect(instruction).toMatch(/The approval of this plan is the only approval there is/);
    expect(instruction).toMatch(/Never plan a step that\s*',\s*'\s*asks the person to confirm/);
  });

  it('tells the implementer the approval is its go-ahead to write', () => {
    const instruction = loop.slice(loop.indexOf('const ODOO_ONLINE_INSTRUCTION'));
    const end = instruction.indexOf('].join');
    const body = instruction.slice(0, end);
    expect(body).toMatch(/approval is final and is your go-ahead to/);
    expect(body).toMatch(/Do not stop to ask for confirmation/);
  });

  it('keeps the summary of a run that changed nothing as the answer', () => {
    const start = workflow.indexOf('if (applied.length === 0) {');
    const strict = workflow.indexOf('changed nothing on the Odoo Online instance');
    expect(start).toBeGreaterThan(-1);
    expect(start).toBeLessThan(strict);
    const branch = workflow.slice(start, strict);
    expect(branch).toMatch(/saveAnswer\(snapshot\.taskId, partial\)/);
    expect(branch.indexOf('saveAnswer')).toBeLessThan(branch.indexOf("'implementing', 'failed'"));
  });

  it('settles a run that reported but changed nothing as a delivered report (task_19049)', () => {
    const start = workflow.indexOf('if (applied.length === 0) {');
    const strict = workflow.indexOf('changed nothing on the Odoo Online instance');
    const branch = workflow.slice(start, strict);
    expect(branch).toMatch(/'implementing', 'testing'[\s\S]*REPORT_ONLY_MESSAGE/);
    // The red outcome is only for a run that produced no report at all.
    expect(branch.indexOf("'implementing', 'testing'")).toBeLessThan(
      branch.indexOf("'implementing', 'failed'"),
    );
  });

  it('never fails an applied change over a verification verdict (task_2978)', () => {
    const validate = workflow.slice(
      workflow.indexOf('private async validateOdooOnline'),
      workflow.indexOf('private async changedTheInstance'),
    );
    expect(validate).not.toMatch(/'testing', 'failed'/);
    expect(validate).toMatch(/appendAnswer/);
    // A report-only run skips the verification pass entirely.
    expect(validate.indexOf('changedTheInstance')).toBeLessThan(
      validate.indexOf('this.verifyOdooOnline(snapshot)'),
    );
  });

  it('tells the verification pass not to press business-action buttons', () => {
    const instruction = loop.slice(loop.indexOf('const ODOO_ONLINE_VERIFY_INSTRUCTION'));
    expect(instruction.slice(0, instruction.indexOf('].join'))).toMatch(
      /Never press a button that runs a business action/,
    );
  });
});

