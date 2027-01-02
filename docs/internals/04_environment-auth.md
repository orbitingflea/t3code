# Environment authentication

[The environment](../../SECURITY.md) owns authorization. Neither a [relay](06_t3-connect.md)
login nor a socket handshake authorizes an RPC. Check each method in
[RpcAuthorization](../../apps/server/src/auth/RpcAuthorization.ts).

## Scoped sessions and delegation

- Exchange can only narrow grants. Ignore retired scopes, reject empty results before consuming
  a link and never expand stored grants on upgrade. Preserve legacy scopes alongside exact permissions.
- Issuing credentials requires `access:write` **and every delegated scope**, including guest reads.
  Revocation and Connect device approval need only `access:write`. Execution scopes already confer
  OS-user authority. Return raw credentials only on creation.
- **`browser-host:serve` is paired, never held.** It lets a browser extension take preview
  requests on its own socket and grants no RPC. No client grant includes it, so a client cannot
  pose as the user's browser by default. A session holding `preview:operate` may put it in a
  pairing link (`authScopeDelegatedBy`). Its socket takes only a session with a proof key, and only
  through a `browser-host` ticket bound to that key (no token or cookie fallback). The host id is
  derived from its session, so no other session can take a host's place or its thread bindings, and
  ending a session drops its bindings. Open tabs are read with `preview:operate`, not
  `orchestration:read`.
- **A browser pairs on its own only with loopback T3 Code.** The extension takes a pairing link only
  for the page's own server and pairs without asking only on loopback; remote servers wait in the
  popup. `/pair-browser` never redeems its token; `also=` links pair automatically only after the
  page's own loopback one-time token pairs.
- Device keys group listings across environments but prove nothing about another host.
  Revoke only on confirmed hosts, covering all sessions bound to that key there.
- Invalid DPoP proofs never fall back to bearer. Keep RPC and browser-host tickets proof-bound. Never put
  long-lived credentials in URLs. Only send upgrade headers on verified direct routes when
  pending connections can be cancelled on network change. Start ticket fallback concurrently
  until [headers have worked at that address](../../packages/client-runtime/src/connection/headerAddressStore.ts).
  A later ticket request must check a plain HTTP address again first. Only the connect that made
  a check may rely on it, [before the check expires](../../packages/client-runtime/src/connection/driver.ts)
  (`ATTEMPT_CHECK_TTL_MS`) and on the same network.
  Plain pairings renew in place. CLI and Connect sessions cannot self-renew.
- Saving or using a secret reference requires `providers:manage` in addition to the method grant.
  Hide the picker without it. Plain typed answers need only the method grant.
- Saving project scripts requires both `settings:write` and
  `orchestration:operate` on every path. Keep gate scripts out of MCP scheduling.

## Non-standard principals

- [Guest shares](../../apps/server/src/guest/GuestShareService.ts) never authorize sessions, RPC,
  sockets or MCP. Require the active share and a hostname still served by Connect.
  Closing, replacing or archiving invalidates every token.
- [Outside MCP](../../apps/server/src/auth/McpOAuth.ts) uses PKCE and stateless registration.
  Reject this audience outside `/mcp` except dedicated [peer routes](05_remote.md#peer-links).
  Declare [tool access](../../apps/server/src/mcp/McpToolAccess.ts) and enforce thread-only access
  in handlers. Workflows choose their own modes, so mutations and webhook paths require the
  highest mode allowed here. Narrower callers may read runs.
- Local MCP credentials belong to one current provider session. Worktrees share discovery files.
  Never write credentials, arguments or environment settings there.
- [Layout commands](../../apps/server/src/workspace/TaskFolders.ts) require human approval of
  exact text per project via a `terminal:operate` client. Recheck caller, policy, file and approval
  after waiting. Never run cleanup for a refused creation. Below Full access, agents get neither
  layout nor setup scripts. Missing threads and modes above the administrative ceiling fail closed.
- Below Full access keep Git hooks disabled throughout PR creation except for a human-approved
  push. Cover configured and file hooks, including known shim inputs. Recheck the digest immediately
  before push. Ask again on changes and fail on unreadable inputs. Isolate approved launchers outside
  checkouts and verify executability where supported. Approval covers named inputs only.
- [Elicitation](../../apps/server/src/mcp/McpClientInput.ts) can restart a sessionless tool.
  Consume the reply before side effects. Decline or cancellation always stops the push.
  Where the app asks the person, require their recorded one-use answer for that exact request
  and state. Never accept an adapter's substitute. Without elicitation keep hooks off.
- **The user's own browser serves only this environment's threads.** A preview call reaches a paired
  browser only from a turn in a thread of this environment (never from an outside MCP client,
  unadopted linked-environment thread, workflow, or scheduled run; enforced in
  [`browserHost.ts`](../../apps/server/src/mcp/toolkits/preview/browserHost.ts)). Calls from a
  disallowed turn in a bound thread are refused rather than silently moved to built-in preview.
- **The browser extension judges what an agent may load.** The extension
  ([`apps/browser-extension`](../../apps/browser-extension)) acts only in tabs it opened for a
  thread or tabs handed over from its popup, refuses non-http(s) URLs, T3 Code's own pages, and
  loopback/private networks unless allowed for that environment
  ([`PagePolicy.ts`](../../apps/browser-extension/src/background/PagePolicy.ts)), and blanks a
  protected tab if a response resolves to a private IP (Safari requires local-network permission).
  It also refuses to pair an origin claiming an environment ID already held at another origin.

### Desktop frontend selection

Only the [native picker](../../apps/desktop/src/window/DesktopFrontendPicker.ts) may grant bridge access
to a new source. Pin a canonical folder or origin plus worktree key. A port can change hands.
[Verify fresh proofs](../../apps/desktop/src/electron/FrontendServer.ts) for connections and assets.
Keep signing keys outside the served tree. The renderer may restore the bundled frontend.

### Reusable dev credential

The [dev token](../operations/00_development.md#reusable-dev-credential) grants admin access on
web dev servers only. Keep signing and revocation independent per host. Never fall back to it
after another credential fails.

## The environment is the filesystem boundary

`filesystem:read` covers the OS user's readable files. [Writes](../../apps/server/src/workspace/WorkspaceFileSystem.ts)
must stay under the workspace root after resolving symlinks.

[Signed assets](../../apps/server/src/assets/AssetAccess.ts) remain valid until expiry after revocation.
Recheck canonical file identity on serve. Only workspace HTML may load additional files beneath
its folder. Exclude hidden paths and links escaping the folder.
