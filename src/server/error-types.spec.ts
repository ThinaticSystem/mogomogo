import type { WebRtcServerProvider } from "./web-rtc-server-provider/interface.ts";
import type { CfRealtimeErrorDetails } from "./web-rtc-server-provider/provider/cf-realtime/error.ts";

import { expectTypeOf, suite, test } from "vitest";

import { Mogomogo } from "./core.ts";
import { ERROR_DETAILS } from "./error-details.ts";
import { MemoryStorageProvider } from "./storage-provider/provider/memory/provider.ts";
import { CfRealtimeWebRtcServerProviderError } from "./web-rtc-server-provider/provider/cf-realtime/error.ts";
import { CfRealtimeWebRtcServerProvider } from "./web-rtc-server-provider/provider/cf-realtime/provider.ts";

suite("types of the errors", () => {
	test("types details by the provider given", ({ expect }) => {
		const mogomogo = new Mogomogo({
			webRtcServerProvider: new CfRealtimeWebRtcServerProvider({ appId: "app", apiToken: "token" }),
			storageProvider: new MemoryStorageProvider(),
		});
		const thrown: unknown = new CfRealtimeWebRtcServerProviderError("failed", {
			operation: "createSession",
			details: { status: 401 },
		});

		expect(mogomogo.isWebRtcServerProviderError(thrown)).toBe(true);
		if (mogomogo.isWebRtcServerProviderError(thrown)) {
			expectTypeOf(thrown.details).toEqualTypeOf<CfRealtimeErrorDetails | undefined>();
			expect(thrown.details?.status).toBe(401);
		}

		if (mogomogo.isMogomogoServerError(thrown)) {
			switch (thrown.code) {
				case "WEB_RTC_SERVER_PROVIDER_ERROR":
					expectTypeOf(thrown.details).toEqualTypeOf<CfRealtimeErrorDetails | undefined>();
					break;
				case "SESSION_NOT_FOUND":
					expectTypeOf(thrown.reason).toEqualTypeOf<"notFound" | "replaced">();
					break;
			}
		}
	});

	test("types details as unknown for a provider which does not tell them", () => {
		const custom = {} as WebRtcServerProvider;
		const mogomogo = new Mogomogo({
			webRtcServerProvider: custom,
			storageProvider: new MemoryStorageProvider(),
		});
		const thrown: unknown = undefined;
		if (mogomogo.isWebRtcServerProviderError(thrown)) expectTypeOf(thrown.details).toBeUnknown();
	});

	test("types details by a custom provider which tells them", () => {
		class MyProvider implements WebRtcServerProvider<{ retryAfter: number }> {
			declare readonly [ERROR_DETAILS]?: { retryAfter: number };
			createSession = async () => ({ sessionId: "" });
			createTrack = (async () => ({})) as unknown as WebRtcServerProvider["createTrack"];
			renegotiateSession = async () => {};
			closeTrack = async () => {};
		}
		const mogomogo = new Mogomogo({
			webRtcServerProvider: new MyProvider(),
			storageProvider: new MemoryStorageProvider(),
		});
		const thrown: unknown = undefined;
		if (mogomogo.isWebRtcServerProviderError(thrown))
			expectTypeOf(thrown.details).toEqualTypeOf<{ retryAfter: number } | undefined>();
	});
});
