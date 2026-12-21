export class MogomogoError extends Error {
	constructor(message?: string, options?: ErrorOptions) {
		super(message, options);
		this.name = "MogomogoError";
	}
}

/** The session does not exist, has been stopped, or has timed out */
export class MogomogoSessionNotFoundError extends MogomogoError {
	readonly mogomogoSessionId: string;

	constructor(mogomogoSessionId: string, options?: ErrorOptions) {
		super(`Mogomogo session not found: ${mogomogoSessionId}`, options);
		this.name = "MogomogoSessionNotFoundError";
		this.mogomogoSessionId = mogomogoSessionId;
	}
}
