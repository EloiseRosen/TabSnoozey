// Apply the same policy to new snoozes and entries saved by older releases.
export function canReopen(url) {
  if (typeof url !== 'string') return false;
  try {
    const parsed = new URL(url);
    return (parsed.protocol === 'https:' || parsed.protocol === 'http:') &&
      !parsed.username && !parsed.password;
  } catch {
    return false;
  }
}
