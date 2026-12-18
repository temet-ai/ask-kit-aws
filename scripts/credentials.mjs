export const meta = {
  purpose:
    "Which identity and account aws uses, and why that one: the names (never values) of AWS_* variables in the environment, whether static keys beat AWS_PROFILE for a bare `aws` call, the profile the kit uses, each profile's kind (sso, assume-role, static keys), the SSO session behind it, whether its token has expired and when the cached client registration ends (read from ~/.aws/sso/cache, never the token), and `sts get-caller-identity` for a bare call and for each profile checked. With reach: true, also the accounts and roles the SSO login can reach.",
  params: { all: "true to check every profile in the config (at most 12), optional", reach: "true to list the accounts and roles the SSO login reaches, optional", of: "the profile whose SSO login to list (default: the kit's profile)" },
  returns:
    "{answer, env:{names, staticKeys, AWS_PROFILE}, bareCall:{source, why, identity:{account, arn}|{error, hint}}, kit:{source, why, profile, identity}, profiles:[{name, kind, region}], identities:[{profile, account, arn}|{profile, error, hint}], sso:{<profile>:{session, startUrl, region, token:{expiresAt, expired, refreshable, registrationExpiresAt}, note?}}, reach?:{session, count, accounts:[{id, name, roles:[name]}]}}",
  example: 'await scripts.run("credentials", { reach: true })',
};

export default async function ({ aws }, { all = false, reach = false, of } = {}) {
  const c = await aws.credentials({ all });
  const who = (i) => (i?.arn ? `answers as ${i.arn} (account ${i.account})` : `fails: ${i?.hint ?? i?.error ?? "unknown"}`);
  const lines = [`A bare \`aws\` call here uses ${c.bareCall.source}: ${c.bareCall.why}. It ${who(c.bareCall.identity)}.`];
  if (c.kit.profile) lines.push(`The kit uses profile ${c.kit.profile} and ${who(c.kit.identity)}. ${aws.envNote[0].toUpperCase()}${aws.envNote.slice(1)}.`);
  for (const [p, s] of Object.entries(c.sso)) if (s.note) lines.push(`Profile ${p}: ${s.note}.`);
  const out = { answer: lines.join(" "), ...c };
  if (reach) {
    try {
      out.reach = await aws.ssoAccounts({ of: of ?? c.kit.profile ?? c.env.AWS_PROFILE ?? "default" });
    } catch (e) {
      out.reach = { error: String(e.message ?? e).slice(0, 300) };
    }
  }
  return out;
}
