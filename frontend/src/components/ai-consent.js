/**
 * T73 P1 — the AI consent screen's summary (§11.6): the short text, then "Full details" linking to the
 * full text on this environment's site ({site}/ai), opened in a new tab. `detailsUrl` comes only from
 * consentDetailsUrl(siteOrigin()) (the Worker-injected site origin); null shows the summary alone.
 * Continue / Not now are the sheet's.
 */
import { html } from "lit";
import { CONSENT_SUMMARY } from "../utils/ai-flow.js";

export function renderConsentSummary(detailsUrl) {
  return html`
    <div class="disclosure">
      <p><strong>${CONSENT_SUMMARY.title}</strong></p>
      ${CONSENT_SUMMARY.paragraphs.map((p) => html`<p>${p}</p>`)}
      ${detailsUrl ? html`<p><a href="${detailsUrl}" target="_blank" rel="noopener noreferrer">${CONSENT_SUMMARY.linkText}</a></p>` : ""}
    </div>
  `;
}
