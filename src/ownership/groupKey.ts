import { createHash } from 'node:crypto';
import { realpathSync } from 'node:fs';

// Plan §3.2 / §3.7: the group name a human types into config.yaml is
// user-controlled text. Used directly as a filename it's both a collision
// risk (two different repos each naming a group "default" would silently
// share one lock file and one identity) and a path-injection surface
// (nothing stops a name containing "../" or a reserved filename from
// reaching the filesystem layer). group_key is instead a content hash of
// the canonical absolute config path plus the group name, so no
// user-controlled string ever reaches a path unsanitised, and the same
// group name in two different repos/configs can never collide.
//
// realpathSync, not path.resolve: resolve() only normalizes a path
// string -- it does NOT dereference symlinks. Two paths that are the same
// file on disk (a symlinked worktree, a symlinked config, a symlinked
// parent directory) but spelled differently would otherwise hash to two
// DIFFERENT group_keys, letting two "different" ownership locks both
// legitimately hold ownership of what is actually one group -- exactly
// the split-brain the ownership primitive exists to prevent, reintroduced
// at the identity layer instead of the locking layer. realpathSync
// resolves every symlink component, so aliases collapse to one identity.
// The config file must already exist when this is called (it's being
// loaded from disk), so a throw here (ENOENT) is a real, actionable
// error, not a case to paper over with a resolve() fallback.
export function groupKey(configPath: string, groupName: string): string {
  const canonical = realpathSync(configPath);
  return createHash('sha256').update(`${canonical}:${groupName}`).digest('hex');
}
