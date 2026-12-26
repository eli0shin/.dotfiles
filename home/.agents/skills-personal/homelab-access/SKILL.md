---
name: homelab-access
description: Sign in to Eli's homelab apps (any *.home.arpa page that asks for Kanidm, such as the trace explorer or OpenObserve) and query OpenObserve's traces, logs and metrics.
---

# Homelab access

Agents sign in to homelab apps as Eli, with his Kanidm passkey, through browse in his Chrome. This is his decision (2026-12-26); agents have no login of their own.

## Sign in

This works on Eli's Mac, where his Chrome and Bitwarden are.

1. Open the app with browse `navigate`. If it shows the app, you are already signed in. OpenObserve shows its own page first: click **Login with SSO**.
2. On "Kanidm auth.home.arpa", submit the username with `eval`. Bitwarden's autofill menu opens when the field has focus and cuts browse off, so `fill` and `click` fail on this page:

   ```js
   (() => {
     document.activeElement?.blur();
     const i = document.querySelector('input[type=text],input[name=username]');
     i.value = 'eli';
     i.dispatchEvent(new Event('input', { bubbles: true }));
     [...document.querySelectorAll('button')].find((b) => b.textContent.trim() === 'Begin').click();
   })()
   ```

3. Click **Use Passkey** with browse. Bitwarden opens a Chrome window of its own, titled "Bitwarden", which browse can't reach.
4. Drive that window with agent-desktop: `agent-desktop snapshot --app "Google Chrome" -i`, check that the window is "Bitwarden", then `agent-desktop click` the ref of the button "Passkey Item - Kanidm auth.home.arpa".
5. The window closes and the tab goes on to the app. Done when a fresh snapshot shows the app itself.

If Bitwarden asks to be unlocked, only Eli can do that: use browse's `handoff`.

Then work through the app's pages, as Eli would.

## Query OpenObserve directly

For SQL without a browser, use the search API with the root login, read from the cluster each time and kept in memory only, never printed, saved or committed:

- **Login:** Secret `openobserve-root` in namespace `openobserve`, keys `ZO_ROOT_USER_EMAIL` and `ZO_ROOT_USER_PASSWORD`. The kubeconfig is `~/code/proxmox-config/talos/generated/kubeconfig` on Eli's Mac.
- **Search:** `POST https://openobserve.home.arpa/api/default/_search?type=traces` (or `logs`, `metrics`) with basic auth and `{"query": {"sql": "...", "start_time": <µs>, "end_time": <µs>, "from": 0, "size": 100}}`.
- **Streams:** `GET /api/default/streams?type=logs`. Traces are in the stream `"default"`.
- **Joining signals:** prefix a stream with its type, as in `"logs"."default"`, to join it in a search of another type.
