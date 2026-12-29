---
name: homelab-access
description: Sign in to Eli's homelab apps through Kanidm. Use when a *.home.arpa page asks for a Kanidm login, or before working in Omada.
---

# Homelab access

Agents sign in to homelab apps as Eli, with his Kanidm passkey, through browse in his Chrome. This is his decision (2026-12-26); agents have no login of their own.

## Sign in

This works on Eli's Mac and on omarchy, which both have his Chrome with Bitwarden. Step 4 differs on omarchy.

1. Open the app with browse `navigate`. If it shows the app, you are already signed in. If the app shows its own login page first, pick its SSO button.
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
   On omarchy, agent-desktop can't see Chrome, and the window is black in screenshots because Eli's Hyprland config hides it. Use the keyboard: check that `hyprctl activewindow -j` shows class `chrome-nngceckbapebfimnlniiiahkandclblb-Default`, then run `wtype -k Tab; sleep 0.4; wtype -k Tab; sleep 0.4; wtype -k Return`. The first Tab lands on the scroll area, the second on the passkey. A third would reach a menu that can turn Bitwarden off for the site.
5. The window closes and the tab goes on to the app. Done when a fresh snapshot shows the app itself.

If Bitwarden asks to be unlocked, only Eli can do that: use browse's `handoff`.

## Omada

Use its UI. Calling its API with the UI's token gets the token invalidated.
