import { suite, test } from "vitest";

import { DEFAULT_BASE_URL, endpointUrl } from "./common.ts";

suite.concurrent("endpointUrl()", () => {
	test("keeps the path of the base URL", ({ expect }) => {
		expect(endpointUrl(DEFAULT_BASE_URL, "apps/a/sessions/new").href).toBe(
			"https://rtc.live.cloudflare.com/v1/apps/a/sessions/new",
		);
	});

	test("accepts a trailing slash on the base URL and a leading slash on the path", ({ expect }) => {
		expect(endpointUrl("https://example.com/v1/", "/apps/a/sessions/new?x=1").href).toBe(
			"https://example.com/v1/apps/a/sessions/new?x=1",
		);
	});
});
