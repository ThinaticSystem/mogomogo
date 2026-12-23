import { hasMogomogoErrorCode, MogomogoError } from "../error.ts";

/**
 * Why a session was not found
 *
 * - `notFound`: it has been stopped, has timed out, or never existed
 * - `replaced`: another mutterer has taken over the mogomogo it was muttering in (e.g. started again in another tab)
 */
export type MogomogoSessionNotFoundReason = "notFound" | "replaced";

/** The session does not exist, has been stopped, has timed out, or has been replaced */
export class MogomogoSessionNotFoundError extends MogomogoError {
	readonly code = "SESSION_NOT_FOUND";
	readonly mogomogoSessionId: string;
	readonly reason: MogomogoSessionNotFoundReason;

	constructor(
		mogomogoSessionId: string,
		{
			reason = "notFound",
			...options
		}: ErrorOptions & { reason?: MogomogoSessionNotFoundReason | undefined } = {},
	) {
		super(
			reason === "replaced"
				? `Mogomogo session replaced: ${mogomogoSessionId}`
				: `Mogomogo session not found: ${mogomogoSessionId}`,
			options,
		);
		this.name = "MogomogoSessionNotFoundError";
		this.mogomogoSessionId = mogomogoSessionId;
		this.reason = reason;
	}
}

/** No mutterer is muttering in the mogomogo */
export class MogomogoNotFoundError extends MogomogoError {
	readonly code = "MOGOMOGO_NOT_FOUND";
	readonly mogomogoKey: string;

	constructor(mogomogoKey: string, options?: ErrorOptions) {
		super(`Mogomogo not found: ${mogomogoKey}`, options);
		this.name = "MogomogoNotFoundError";
		this.mogomogoKey = mogomogoKey;
	}
}

/** Whether {@link thrown} is a {@link MogomogoSessionNotFoundError} */
export const isMogomogoSessionNotFoundError = (
	thrown: unknown,
): thrown is MogomogoSessionNotFoundError => hasMogomogoErrorCode(thrown, "SESSION_NOT_FOUND");

/** Whether {@link thrown} is a {@link MogomogoNotFoundError} */
export const isMogomogoNotFoundError = (thrown: unknown): thrown is MogomogoNotFoundError =>
	hasMogomogoErrorCode(thrown, "MOGOMOGO_NOT_FOUND");
