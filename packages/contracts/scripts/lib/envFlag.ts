/**
 * An on/off environment flag of the deploy and keeper scripts. Unset, empty or `0` is off; `1` is on; anything else
 * (`true`, `yes`, a typo) is refused by name. Before this, every value but `1` silently meant off, so `DEPLOY_LOCAL=true`
 * ran a real deploy; widening "on" to `true`/`yes` instead would also widen what turns on the spend and safety-bypass
 * flags (SUBMIT, DEPLOY_ANY_DEPLOYER), so only the one spelling the scripts document turns a flag on.
 * (DRY_RUN in create-safe-v5.ts keeps its own wider rule: there "on" is the safe direction.)
 */
export function envFlag(name: string, env: NodeJS.ProcessEnv = process.env): boolean {
  const raw = (env[name] ?? '').trim();
  if (raw === '' || raw === '0') return false;
  if (raw === '1') return true;
  throw new Error(`${name} must be 1 (on) or 0 / unset (off), got ${JSON.stringify(env[name])}`);
}
