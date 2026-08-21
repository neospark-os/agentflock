/**
 * Opening a desktop browser is always an explicit human opt-in.
 *
 * This is deliberately stricter than treating `--no-open` as an escape
 * hatch: automated commands and tests must be unable to steal focus merely
 * because a caller forgot a negative flag. `--no-open` remains accepted as
 * a backwards-compatible veto when both flags are present.
 */
export function shouldOpenDesktopBrowser(flags: Record<string, string>): boolean {
  return flags.open === 'true' && flags['no-open'] !== 'true';
}
