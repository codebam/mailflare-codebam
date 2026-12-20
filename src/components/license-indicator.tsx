"use client";

// Fork: self-hosted installs have no Pro/Team plan to sell, so the host never
// renders the "Upgrade" pill next to the header search in app plugin layouts.
// The component stays exported because pinned app plugins import it from
// @mailflare/plugin-sdk/host/components/license-indicator.
export function LicenseIndicator() {
	return null;
}
