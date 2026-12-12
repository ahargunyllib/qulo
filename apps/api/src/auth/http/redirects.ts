import type { SignInErrorCode } from "@qulo/api";

const HOME = "/";

/**
 * Where to send the person after sign-in. Only a path on this origin is
 * accepted. Anything else (an absolute URL, `//host`, `/\host`) becomes `/`,
 * so sign-in can't be used as an open redirect.
 */
export const returnToPath = (raw: string | undefined): string => {
  if (raw === undefined || !raw.startsWith("/")) {
    return HOME;
  }

  const second = raw.charAt(1);

  return second === "/" || second === "\\" ? HOME : raw;
};

/**
 * The web app's sign-in page reads `signInError` from the URL and explains
 * what went wrong.
 */
export const errorPath = (code: SignInErrorCode): string =>
  `/sign-in?${new URLSearchParams({ signInError: code }).toString()}`;
