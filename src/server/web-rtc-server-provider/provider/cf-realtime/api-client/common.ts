import { hasMogomogoErrorCode, MogomogoError } from "../../../../../error.ts";

export interface CommonOpts {
	/**
	 * @default globalThis.fetch
	 */
	fetch?: typeof globalThis.fetch;
	/**
	 * @default `https://rtc.live.cloudflare.com/v1`
	 */
	baseUrl?: string;
}

export const DEFAULT_BASE_URL = "https://rtc.live.cloudflare.com/v1";

/**
 * Resolve an API endpoint URL against {@link baseUrl} while keeping the path of {@link baseUrl}
 *
 * NOTE: `new URL("/apps/...", "https://rtc.live.cloudflare.com/v1")` drops `/v1`,
 *       so the relative path is joined to the base path explicitly.
 * @param baseUrl e.g. `https://rtc.live.cloudflare.com/v1` (a trailing slash is allowed)
 * @param relativePath e.g. `apps/:appId/sessions/new` (a leading slash is allowed)
 */
export const endpointUrl = (baseUrl: string, relativePath: string) =>
	new URL(relativePath.replace(/^\/+/, ""), baseUrl.endsWith("/") ? baseUrl : `${baseUrl}/`);

/**
 * A request to the Cloudflare Realtime API failed: it could not be sent (network, DNS, ...),
 * or the API responded with an error status ({@link status})
 */
export class CfRealtimeApiError extends MogomogoError {
	readonly code = "CF_REALTIME_API_ERROR";
	/** The HTTP status, if the API responded */
	readonly status: number | undefined;
	/** The body of the error response, if the API responded (may be truncated) */
	readonly responseBody: string | undefined;

	/**
	 * Run {@link process}, wrapping whatever it throws in {@link CfRealtimeApiError}
	 * @throws {@link CfRealtimeApiError}
	 */
	static async wrapThrown<R>(process: () => Promise<R>): Promise<R> {
		try {
			return await process();
		} catch (thrown) {
			if (isCfRealtimeApiError(thrown)) throw thrown;
			throw new CfRealtimeApiError(
				`Request to Cloudflare Realtime failed: ${thrown instanceof Error ? thrown.message : String(thrown)}`,
				{ cause: thrown },
			);
		}
	}

	constructor(
		message?: string,
		{
			status,
			responseBody,
			...options
		}: ErrorOptions & { status?: number | undefined; responseBody?: string | undefined } = {},
	) {
		super(message, options);
		this.name = "CfRealtimeApiError";
		this.status = status;
		this.responseBody = responseBody;
	}
}

/** Whether {@link thrown} is a {@link CfRealtimeApiError} */
export const isCfRealtimeApiError = (thrown: unknown): thrown is CfRealtimeApiError =>
	hasMogomogoErrorCode(thrown, "CF_REALTIME_API_ERROR");

const MAX_RESPONSE_BODY_LENGTH = 1_000;

/**
 * Handle {@link Response}
 * @throws {@link CfRealtimeApiError} When the response is not ok
 */
export const handleResponse = async <TBody>(response: Response): Promise<TBody> => {
	if (!response.ok) {
		const body = await response.text().catch(() => undefined);
		throw new CfRealtimeApiError(`Cloudflare Realtime responded ${response.status}`, {
			status: response.status,
			responseBody: body?.slice(0, MAX_RESPONSE_BODY_LENGTH),
		});
	}

	return response.json() as Promise<TBody>;
};
