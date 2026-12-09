import { decideSuperuserChange } from './me.controller';
import { alertRecipients } from '../estate/estate-monitor.service';

/** The superuser role (ADR-096 follow-up): who may change it, and who gets the alerts. */

const admin = { isAdmin: true, isSuperuser: false, isActive: true };
const superuser = { isAdmin: true, isSuperuser: true, isActive: true };
const member = { isAdmin: false, isSuperuser: false, isActive: true };

describe('decideSuperuserChange', () => {
  it('lets a superuser grant the role to an administrator', () => {
    expect(decideSuperuserChange({ isSuperuser: true }, admin, { isSuperuser: true })).toEqual({
      next: true,
      removes: false,
    });
  });

  it('refuses an administrator who is not a superuser, either way', () => {
    expect(decideSuperuserChange({ isSuperuser: false }, admin, { isSuperuser: true }).refusal?.status).toBe(403);
    expect(decideSuperuserChange({}, superuser, { isSuperuser: false }).refusal?.status).toBe(403);
  });

  it('refuses a plain admin demoting or deactivating a superuser', () => {
    expect(decideSuperuserChange({}, superuser, { isAdmin: false }).refusal?.status).toBe(403);
    expect(decideSuperuserChange({}, superuser, { isActive: false }).refusal?.status).toBe(403);
  });

  it('lets a plain admin change everything else about a superuser', () => {
    expect(decideSuperuserChange({}, superuser, {})).toEqual({ removes: false });
    expect(decideSuperuserChange({}, superuser, { isSuperuser: true })).toEqual({ removes: false });
  });

  it('refuses the role for an account that is not an administrator', () => {
    const outcome = decideSuperuserChange({ isSuperuser: true }, member, { isSuperuser: true });
    expect(outcome.refusal).toEqual({ status: 400, message: 'A superuser must also be an administrator.' });
  });

  it('allows it when the same request makes the account an administrator', () => {
    expect(
      decideSuperuserChange({ isSuperuser: true }, member, { isAdmin: true, isSuperuser: true }),
    ).toEqual({ next: true, removes: false });
  });

  it('clears the flag when a superuser is demoted, and reports the removal', () => {
    expect(decideSuperuserChange({ isSuperuser: true }, superuser, { isAdmin: false })).toEqual({
      next: false,
      removes: true,
    });
  });

  it('reports a removal on revoke and on deactivation', () => {
    expect(decideSuperuserChange({ isSuperuser: true }, superuser, { isSuperuser: false }).removes).toBe(true);
    expect(decideSuperuserChange({ isSuperuser: true }, superuser, { isActive: false }).removes).toBe(true);
  });
});

describe('alertRecipients', () => {
  it('sends to the superusers only', () => {
    const outcome = alertRecipients([
      { email: 'bintang@linkederp.com', isSuperuser: true },
      { email: 'ilham@linkederp.com', isSuperuser: false },
      { email: 'ferry@linkederp.com', isSuperuser: false },
    ]);
    expect(outcome.recipients).toEqual(['bintang@linkederp.com']);
    expect(outcome.reason).toMatch(/superuser/);
  });

  it('falls back to every administrator when there is no superuser', () => {
    const outcome = alertRecipients([
      { email: 'a@x.com', isSuperuser: false },
      { email: 'b@x.com', isSuperuser: false },
    ]);
    expect(outcome.recipients).toEqual(['a@x.com', 'b@x.com']);
    expect(outcome.reason).toMatch(/no superuser is configured/);
  });

  it('sends nothing when there is nobody', () => {
    expect(alertRecipients([]).recipients).toEqual([]);
  });
});
