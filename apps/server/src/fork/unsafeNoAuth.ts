import { AuthSessionId, AuthStandardClientScopes } from "@t3tools/contracts";

import type { AuthenticatedSession } from "../auth/EnvironmentAuth.ts";

/** The session `T3CODE_UNSAFE_NO_AUTH` grants. */
const UNSAFE_NO_AUTH_SESSION_ID = AuthSessionId.make("unsafe-no-auth");

export const UNSAFE_NO_AUTH_SESSION: AuthenticatedSession & { readonly audience?: undefined } = {
  sessionId: UNSAFE_NO_AUTH_SESSION_ID,
  subject: "unsafe-no-auth",
  method: "browser-session-cookie",
  scopes: AuthStandardClientScopes,
};

/** The unsafe no-auth session has no stored row in SessionStore, so it never invalidates. */
export const isUnsafeNoAuthSession = (sessionId: AuthSessionId) =>
  sessionId === UNSAFE_NO_AUTH_SESSION_ID;
