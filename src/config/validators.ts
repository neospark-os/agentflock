export type HttpUrlValidation = { ok: true } | { ok: false; reason: 'absolute' | 'protocol' };

export function validateHttpUrl(value: string): HttpUrlValidation {
  let url: URL;
  try {
    url = new URL(value);
  } catch {
    return { ok: false, reason: 'absolute' };
  }
  return url.protocol === 'http:' || url.protocol === 'https:'
    ? { ok: true }
    : { ok: false, reason: 'protocol' };
}

export function isEnvironmentVariableName(value: string): boolean {
  return /^[A-Za-z_][A-Za-z0-9_]*$/.test(value);
}

// Agent CLI overrides are resolved through PATH. Keeping this to a bare name
// prevents a repository-owned config from making the otherwise read-only
// `doctor` command execute a relative or absolute payload path.
export function isBareExecutableName(value: string): boolean {
  return value !== '.' && value !== '..' && !value.includes('/') && !value.includes('\\');
}
