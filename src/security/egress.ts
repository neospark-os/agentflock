// Plan §3.3: "egress policy applies to every remote transport, no
// exceptions" -- before ANY diff or captured verification-command
// output is sent to a remote (API-based) coordinator, it passes through
// this module. Only a genuinely local model (not in v1 scope) is exempt,
// because there content never leaves the host.

export interface RedactionResult {
  text: string;
  redactedCount: number;
}

interface SecretPattern {
  name: string;
  // Capture group 1, when present, is the sensitive part to blank --
  // this lets a pattern keep a harmless prefix (e.g. "Bearer ") visible
  // in the redacted output while still hiding the actual secret.
  pattern: RegExp;
}

// Deliberately over-inclusive rather than under-inclusive: a false
// positive here costs the coordinator a slightly less legible diff; a
// false negative leaks a real credential off the machine. Patterns cover
// the shapes most likely to appear in a diff or in verification-command
// stdout/stderr (§3.3's explicit catch: a failing test can print a secret
// as easily as a diff can).
const SECRET_PATTERNS: SecretPattern[] = [
  { name: 'aws-access-key-id', pattern: /\bAKIA[0-9A-Z]{16}\b/g },
  { name: 'aws-secret-access-key', pattern: /\b[A-Za-z0-9/+=]{40}\b(?=.*(?:aws|secret)|)/gi },
  { name: 'github-token', pattern: /\bgh[pousr]_[A-Za-z0-9]{36,255}\b/g },
  { name: 'openai-key', pattern: /\bsk-[A-Za-z0-9]{20,}\b/g },
  { name: 'anthropic-key', pattern: /\bsk-ant-[A-Za-z0-9_-]{20,}\b/g },
  { name: 'slack-token', pattern: /\bxox[baprs]-[A-Za-z0-9-]{10,}\b/g },
  { name: 'private-key-block', pattern: /-----BEGIN [A-Z ]*PRIVATE KEY-----[\s\S]*?-----END [A-Z ]*PRIVATE KEY-----/g },
  { name: 'bearer-token', pattern: /\b(Bearer\s+)[A-Za-z0-9._-]{16,}\b/g },
  // Generic ENV_VAR_LOOKING_NAME=value / "key": "value" assignments where
  // the name plainly says secret/token/password/key -- this is the
  // pattern most likely to false-positive, kept last and narrowly scoped
  // to names containing those words specifically so it doesn't eat
  // ordinary code identifiers.
  {
    name: 'generic-credential-assignment',
    pattern: /\b([A-Za-z_][A-Za-z0-9_]*(?:SECRET|TOKEN|PASSWORD|API_KEY|APIKEY)[A-Za-z0-9_]*\s*[:=]\s*)["']?[^\s"'\n]{6,}["']?/gi,
  },
];

export function redactSecrets(text: string): RedactionResult {
  let redactedCount = 0;
  let out = text;
  for (const { pattern, name } of SECRET_PATTERNS) {
    out = out.replace(pattern, (match, prefix?: string) => {
      redactedCount += 1;
      if (prefix) return `${prefix}[REDACTED:${name}]`;
      return `[REDACTED:${name}]`;
    });
  }
  return { text: out, redactedCount };
}

export interface DiffSizeResult {
  text: string;
  truncated: boolean;
  originalBytes: number;
}

// "Large diffs summarised, not truncated silently -- the coordinator is
// told what was omitted" (§3.3). This module only enforces the size cap
// and states the omission plainly; producing an actual summary of the
// omitted content is a coordinator-side concern, out of scope here.
export function enforceMaxDiffSize(diff: string, maxBytes: number): DiffSizeResult {
  const originalBytes = Buffer.byteLength(diff, 'utf8');
  if (originalBytes <= maxBytes) {
    return { text: diff, truncated: false, originalBytes };
  }
  const buf = Buffer.from(diff, 'utf8').subarray(0, maxBytes);
  const truncatedText = buf.toString('utf8');
  return {
    text: `${truncatedText}\n\n[...diff truncated: ${originalBytes} bytes total, ${maxBytes} bytes shown, ${
      originalBytes - maxBytes
    } bytes omitted...]`,
    truncated: true,
    originalBytes,
  };
}

// Minimal glob support: '*' matches within a path segment, '**' matches
// across segments, otherwise literal. Enough for config patterns like
// ".env", "**/*.pem", "secrets/**" -- not a general-purpose glob engine.
function globToRegExp(glob: string): RegExp {
  let re = '';
  for (let i = 0; i < glob.length; i++) {
    const c = glob[i]!;
    if (c === '*' && glob[i + 1] === '*') {
      // "**/" matches zero or more whole directory segments -- so
      // "**/.env" matches BOTH "src/.env" and a top-level ".env", which
      // is what every real glob tool (and a human reading the config)
      // expects "**/" to mean. A bare "**" (not followed by "/") matches
      // anything, same as before.
      if (glob[i + 2] === '/') {
        re += '(?:.*/)?';
        i += 2;
      } else {
        re += '.*';
        i += 1;
      }
    } else if (c === '*') {
      re += '[^/]*';
    } else if ('.+^${}()|[]\\'.includes(c)) {
      re += `\\${c}`;
    } else {
      re += c;
    }
  }
  return new RegExp(`^${re}$`);
}

// Enforced even if verification_commands would otherwise touch an
// excluded path (§3.3) -- applied to the LIST of paths a turn's evidence
// says it touched, so an excluded path never even reaches the diff/output
// that gets sent remotely in the first place.
export function pathIsExcluded(path: string, excludeGlobs: string[]): boolean {
  return excludeGlobs.some((glob) => globToRegExp(glob).test(path));
}

export interface EgressPolicy {
  maxDiffBytes: number;
  excludedPathGlobs: string[];
}

export const DEFAULT_EGRESS_POLICY: EgressPolicy = {
  maxDiffBytes: 200_000,
  // Common secret-bearing filenames/globs, on by default -- a config can
  // add to this list but this floor is not user-removable from here (the
  // config layer, not yet built, is where "add more" would live).
  excludedPathGlobs: ['**/.env', '**/.env.*', '**/*.pem', '**/*.key', '**/id_rsa', '**/id_ed25519', '**/*credentials*'],
};

export interface PreparedEgressPayload {
  diff: string;
  capturedOutput: string;
  redactedCount: number;
  diffTruncated: boolean;
  excludedPaths: string[];
}

// The one call site every remote-transport coordinator call must go
// through before anything leaves the machine (§3.3: "before anything is
// sent"). Redacts the diff AND captured verification-command
// stdout/stderr (not just the diff -- a leaked credential in a failing
// test's error output is exactly as real a leak as one in a diff),
// enforces the diff size cap, and reports which touched paths were
// excluded so the caller can drop them from what it sends.
export function prepareForEgress(
  input: { diff: string; capturedOutput: string; pathsTouched: string[] },
  policy: EgressPolicy = DEFAULT_EGRESS_POLICY
): PreparedEgressPayload {
  const excludedPaths = input.pathsTouched.filter((p) => pathIsExcluded(p, policy.excludedPathGlobs));
  const sized = enforceMaxDiffSize(input.diff, policy.maxDiffBytes);
  const diffRedaction = redactSecrets(sized.text);
  const outputRedaction = redactSecrets(input.capturedOutput);
  return {
    diff: diffRedaction.text,
    capturedOutput: outputRedaction.text,
    redactedCount: diffRedaction.redactedCount + outputRedaction.redactedCount,
    diffTruncated: sized.truncated,
    excludedPaths,
  };
}
