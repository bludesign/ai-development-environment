export const returnPathHeader = "x-aide-return-path";

export function localReturnPath(value?: string | null): string | null {
  if (!value?.startsWith("/") || value.startsWith("//")) return null;
  try {
    const base = new URL("https://aide.invalid");
    const destination = new URL(value, base);
    if (
      destination.origin !== base.origin ||
      destination.pathname.startsWith("//")
    ) {
      return null;
    }
    return `${destination.pathname}${destination.search}${destination.hash}`;
  } catch {
    return null;
  }
}

export function signInPath(locale: string, value: string | null): string {
  const path = `/${locale}/sign-in`;
  const returnTo = localReturnPath(value);
  return returnTo ? `${path}?${new URLSearchParams({ returnTo })}` : path;
}
