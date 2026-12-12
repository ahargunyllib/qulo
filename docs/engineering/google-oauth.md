# Google OAuth consent screen

How to set up the screen Google shows when someone signs in to Qulo with Google. The owner does this by hand in the Google Cloud Console: no code or deploy can do it. Do it once the landing page, the [Privacy Policy](https://qulo.ahargunyllib.dev/privacy) and the [Terms](https://qulo.ahargunyllib.dev/terms) are live in production (#117).

Google renames these pages from time to time. The steps below use the names in the Google Auth Platform (**APIs & Services → OAuth consent screen**). If a name has changed, look for the same field.

## What Qulo asks Google for

Qulo asks only for `openid email profile` (`apps/api/src/auth/google-sign-in.ts`). These are non-sensitive scopes, so Google needs no security review. It may still check the branding before it shows Qulo's name on the consent screen.

## Values to enter

| Field | Value |
| --- | --- |
| App name | `Qulo` |
| User support email | The owner's own email. Google shows it on the consent screen. |
| App logo | None. A logo makes Google review the branding before it shows it. Add one later if wanted. |
| Application home page | `https://qulo.ahargunyllib.dev/` |
| Application privacy policy link | `https://qulo.ahargunyllib.dev/privacy` |
| Application terms of service link | `https://qulo.ahargunyllib.dev/terms` |
| Authorized domains | `ahargunyllib.dev` |
| Developer contact information | The owner's own email. Only Google sees it. |
| Audience (user type) | External |
| Publishing status | In production |
| Scopes (Data Access) | `openid`, `.../auth/userinfo.email`, `.../auth/userinfo.profile` |

The OAuth client in **Clients** must list this authorized redirect URI:

```text
https://qulo.ahargunyllib.dev/api/auth/google/callback
```

## Steps

1. Open the Google Cloud project that holds Qulo's OAuth client. Its client ID is the Worker's `GOOGLE_CLIENT_ID` secret.
2. **Branding:** fill in the app name, the support email, the three links and the developer contact from the table above. Add `ahargunyllib.dev` under **Authorized domains**.
3. The authorized domain must be verified as the owner's in [Google Search Console](https://search.google.com/search-console). If it isn't verified yet, add `ahargunyllib.dev` there as a **Domain** property and add the TXT record it gives to the zone in Cloudflare DNS.
4. **Audience:** check that the user type is **External**. If the status is **Testing**, press **Publish app**. While the app is in testing, only listed test users can sign in, and their sign-ins expire after 7 days.
5. **Data Access:** check that only the three scopes above are listed. Remove any others.
6. **Clients:** open the web client and check the redirect URI above.
7. **Verification Center:** if Google asks to verify the branding, submit it. With no logo and only non-sensitive scopes, this is usually quick, or not needed at all.

## Check it

1. In a private window, open `https://qulo.ahargunyllib.dev/sign-in` and press **Continue with Google**.
2. The consent screen should say **Qulo**, not the bare domain or the project's ID. Its links to the Privacy Policy and the Terms should open Qulo's pages.
3. Finish the sign-in. You should land on your **Venues**.

If Google shows "This app isn't verified" or "Access blocked", the app is still in testing, or the branding is waiting for review. Check **Audience** and the **Verification Center**.

## When something changes

- **The Privacy Policy or the Terms move.** Update the links here and in **Branding**.
- **Qulo asks Google for a new scope.** Update the **Data Access** list. A sensitive scope needs Google's review before it works for everyone.
- **The domain changes.** Update the links, the authorized domain, the redirect URI and the Worker's app URL together.
