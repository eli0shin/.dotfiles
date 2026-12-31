import type { ExtensionAPI } from "@earendil-works/pi-coding-agent";
import webFetch from "./web-fetch.ts";
import webSearch from "./web-search.ts";

// web_search and web_fetch, copied from Omarchy's Pi package
// (default/agents/pi in github.com/omacom/omarchy at 9ccf614, MIT, see LICENSE)
// and changed here since: Exa then Brave, and browse for a page web_fetch can't read.
export default function webTools(pi: ExtensionAPI): void {
  webSearch(pi);
  webFetch(pi);
}
