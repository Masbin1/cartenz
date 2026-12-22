/**
 * The production branch of a project: a `production` environment, or `main`
 * on Odoo.sh / on-premise (the live business, ADR-028) whatever kind it was
 * declared as. The workspace keeps an ask-only conversation there: requests
 * are questions and the tool policy refuses every write.
 */
export function isProductionBranch(
  projectType: string,
  environmentKind: string | null,
  branch: string | null,
): boolean {
  if (environmentKind === 'production') return true;
  return (projectType === 'odoo_sh' || projectType === 'on_premise') && branch === 'main';
}
