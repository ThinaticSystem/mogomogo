/** Parameters of the Opus codec in SDP (RFC 7587) */
export interface OpusParameters {
	/** `stereo` and `sprop-stereo` */
	stereo?: boolean | undefined;
	/** `maxaveragebitrate` in bits per second (6000 - 510000) */
	maxAverageBitrate?: number | undefined;
	/**
	 * `usedtx`
	 *
	 * DTX stops sending packets while the input is (nearly) silent.
	 * It saves bandwidth for voice, but works like a noise gate and cuts quiet passages of music.
	 */
	useDtx?: boolean | undefined;
	/** `useinbandfec` */
	useInbandFec?: boolean | undefined;
	/** `cbr` */
	cbr?: boolean | undefined;
	/** `maxplaybackrate` in Hz */
	maxPlaybackRate?: number | undefined;
}

const OPUS_RTPMAP_PATTERN = /^a=rtpmap:(\d+) opus\/48000(?:\/\d+)?$/i;

const toFmtpEntries = (params: OpusParameters): [string, string][] => {
	const boolean = (value: boolean) => (value ? "1" : "0");
	const entries: [string, string][] = [];
	if (params.stereo !== undefined) {
		entries.push(["stereo", boolean(params.stereo)], ["sprop-stereo", boolean(params.stereo)]);
	}
	if (params.maxAverageBitrate !== undefined) {
		const bitrate = Math.round(Math.min(Math.max(params.maxAverageBitrate, 6_000), 510_000));
		entries.push(["maxaveragebitrate", `${bitrate}`]);
	}
	if (params.useDtx !== undefined) entries.push(["usedtx", boolean(params.useDtx)]);
	if (params.useInbandFec !== undefined) {
		entries.push(["useinbandfec", boolean(params.useInbandFec)]);
	}
	if (params.cbr !== undefined) entries.push(["cbr", boolean(params.cbr)]);
	if (params.maxPlaybackRate !== undefined) {
		entries.push(["maxplaybackrate", `${Math.round(params.maxPlaybackRate)}`]);
	}
	return entries;
};

const applyToLines = (
	lines: readonly string[],
	overrides: readonly (readonly [string, string])[],
): string[] => {
	const payloadTypes = new Set(
		lines.flatMap((line) => {
			const matched = OPUS_RTPMAP_PATTERN.exec(line);
			return matched ? [matched[1]!] : [];
		}),
	);
	if (payloadTypes.size === 0) return [...lines];

	const buildFmtp = (payloadType: string, current: string) => {
		const entries = new Map<string, string>(
			current
				.split(";")
				.map((entry) => entry.trim())
				.filter((entry) => entry !== "")
				.map((entry) => {
					const [key = "", ...value] = entry.split("=");
					return [key.trim(), value.join("=").trim()] as const;
				}),
		);
		for (const [key, value] of overrides) entries.set(key, value);
		return `a=fmtp:${payloadType} ${[...entries].map(([key, value]) => `${key}=${value}`).join(";")}`;
	};

	const handled = new Set<string>();
	const replaced = lines.map((line) => {
		const matched = /^a=fmtp:(\d+) (.*)$/.exec(line);
		if (!matched || !payloadTypes.has(matched[1]!)) return line;
		handled.add(matched[1]!);
		return buildFmtp(matched[1]!, matched[2]!);
	});

	return replaced.flatMap((line) => {
		const matched = OPUS_RTPMAP_PATTERN.exec(line);
		if (!matched || handled.has(matched[1]!)) return [line];
		return [line, buildFmtp(matched[1]!, "")];
	});
};

/**
 * Set Opus parameters on every Opus payload type of the SDP
 *
 * Existing parameters are kept unless overridden.
 * When a payload type has no `a=fmtp` line in its media section,
 * one is inserted right after its `a=rtpmap` line.
 */
export const applyOpusParameters = (sdp: string, params: OpusParameters): string => {
	const overrides = toFmtpEntries(params);
	if (overrides.length === 0) return sdp;

	const lineBreak = sdp.includes("\r\n") ? "\r\n" : "\n";

	// Split into the session section and media sections (each starting with `m=`)
	const sections: string[][] = [[]];
	for (const line of sdp.split(lineBreak)) {
		if (line.startsWith("m=")) sections.push([]);
		sections.at(-1)!.push(line);
	}

	return sections.flatMap((section) => applyToLines(section, overrides)).join(lineBreak);
};
