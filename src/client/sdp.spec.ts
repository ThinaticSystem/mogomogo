import { suite, test } from "vitest";

import { applyOpusParameters } from "./sdp.ts";

const SDP = [
	"v=0",
	"m=audio 9 UDP/TLS/RTP/SAVPF 111 63",
	"a=rtpmap:111 opus/48000/2",
	"a=rtcp-fb:111 transport-cc",
	"a=fmtp:111 minptime=10;useinbandfec=1",
	"a=rtpmap:63 red/48000/2",
	"a=fmtp:63 111/111",
	"",
].join("\r\n");

suite.concurrent("applyOpusParameters()", () => {
	test("overrides and appends parameters of the Opus payload type", ({ expect }) => {
		const result = applyOpusParameters(SDP, {
			stereo: true,
			maxAverageBitrate: 256_000,
			useDtx: false,
			useInbandFec: true,
		});

		expect(result.split("\r\n")).toContain(
			"a=fmtp:111 minptime=10;useinbandfec=1;stereo=1;sprop-stereo=1;maxaveragebitrate=256000;usedtx=0",
		);
		// Other payload types are untouched
		expect(result.split("\r\n")).toContain("a=fmtp:63 111/111");
	});

	test("inserts an fmtp line when it does not exist", ({ expect }) => {
		const sdp = ["m=audio 9 UDP/TLS/RTP/SAVPF 109", "a=rtpmap:109 OPUS/48000/2", ""].join("\n");

		expect(applyOpusParameters(sdp, { stereo: false })).toBe(
			[
				"m=audio 9 UDP/TLS/RTP/SAVPF 109",
				"a=rtpmap:109 OPUS/48000/2",
				"a=fmtp:109 stereo=0;sprop-stereo=0",
				"",
			].join("\n"),
		);
	});

	test("clamps the bitrate into the range of Opus", ({ expect }) => {
		expect(applyOpusParameters(SDP, { maxAverageBitrate: 1_000_000 })).toContain(
			"maxaveragebitrate=510000",
		);
	});

	test("returns the SDP as is without parameters or Opus", ({ expect }) => {
		expect(applyOpusParameters(SDP, {})).toBe(SDP);
		expect(applyOpusParameters("v=0\r\nm=video 9 UDP/TLS/RTP/SAVPF 96\r\n", { stereo: true })).toBe(
			"v=0\r\nm=video 9 UDP/TLS/RTP/SAVPF 96\r\n",
		);
	});
});
