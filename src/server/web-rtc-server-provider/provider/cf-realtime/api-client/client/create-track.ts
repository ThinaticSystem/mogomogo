import type { DeepReadonly } from "../../util/type.ts";
import type { CommonOpts } from "../common.ts";
import type { paths } from "../schema.ts";

import { DEFAULT_BASE_URL, endpointUrl, handleResponse, CfRealtimeApiError } from "../common.ts";

type Schema = paths["/apps/{appId}/sessions/{sessionId}/tracks/new"]["post"];

export namespace CreateTrack {
	export type Request = DeepReadonly<
		Omit<Schema["parameters"], "header"> & {
			header: {
				apiToken: string;
			};
		} & {
			body?: NonNullable<Schema["requestBody"]>["content"]["application/json"];
		}
	>;
	export type Response = Schema["responses"]["200"]["content"]["application/json"];
	export type Opts = CommonOpts;
}

/**
 * POST `/apps/:appId/sessions/:sessionId/tracks/new`
 * @throws {@link CfRealtimeApiError}
 */
export const createTrack = async (
	{ path: { appId, sessionId }, header: { apiToken }, body }: CreateTrack.Request,
	{
		fetch = globalThis.fetch,
		baseUrl = DEFAULT_BASE_URL,
	}: CreateTrack.Opts = {},
) =>
	CfRealtimeApiError.wrapThrown(async () => {
		const response = await fetch(
			endpointUrl(baseUrl, `apps/${appId}/sessions/${sessionId}/tracks/new`),
			{
				method: "POST",
				headers: {
					"Content-Type": "application/json",
					Authorization: `Bearer ${apiToken}`,
				},
				body: body ? JSON.stringify(body) : null,
			},
		);
		return handleResponse<CreateTrack.Response>(response);
	});
