/**
 * The error contract shared by every c8ctl host (the CLI and embedders such as Desktop Modeler).
 *
 * Hosts branch on `code`, never on `message`: the message is for people
 * and may change between versions. `field` names the input that caused
 * the error, `problem` carries an RFC 9457 problem detail from the
 * cluster unchanged, and `details` holds structured data for the code
 * (see `C8CTL_ERROR_CODES`).
 */

/** RFC 9457 problem detail, as returned by the Camunda REST API. */
export interface ProblemDetail {
	type?: string;
	title?: string;
	status?: number;
	detail?: string;
	instance?: string;
	[key: string]: unknown;
}

/**
 * The error code catalog. One entry per code, with the condition it
 * describes. Codes are stable; adding a code is not a breaking change,
 * removing or renaming one is.
 */
export const C8CTL_ERROR_CODES = {
	"invalid-input": "An input is missing or invalid (see `field`).",
	"invalid-config":
		"camunda.json or its deployResources field is invalid or unreadable.",
	"empty-selection": "deployResources selects no files.",
	"read-error": "A file selected for deployment cannot be read.",
	"no-deployable-files": "The given paths contain no deployable files.",
	"duplicate-definition-ids":
		"Several resources in one deployment share a process or decision ID.",
	"duplicate-resource-names":
		"Several resources in one deployment share a multipart filename.",
	"profile-not-found": "The profile does not exist (see `field`).",
	"profile-exists": "A profile with this name already exists.",
	"data-dir-unavailable":
		"The c8ctl data directory (or a file in it) cannot be created, read or written (see details.path, details.fsCode).",
	"invalid-connection":
		"The cluster configuration is incomplete or invalid, e.g. BASIC auth without a password (see details.issues).",
	"connection-failed":
		'The cluster, or the OAuth token endpoint (`field: "oAuthUrl"`, status in details.status), cannot be reached.',
	unauthorized: "The cluster rejected the credentials (HTTP 401).",
	forbidden: "The credentials lack the permission (HTTP 403).",
	"payload-too-large": "The request exceeds the cluster's size limit (413).",
	"not-found": "The requested resource does not exist (HTTP 404).",
	"outcome-unknown":
		"A create (deployment, process instance, message, signal) was sent but its answer was lost (HTTP 502/504 or a dropped connection): it may have been applied. Check before retrying (see details.operationId, details.attempts).",
	"request-rejected": "The cluster rejected the request (see problem).",
	"deployment-rejected": "The cluster rejected the deployment (see problem).",
	"incomplete-deployment":
		"The cluster's response does not cover every file that was sent.",
	"response-too-large":
		"The response is larger than the caller accepts (e.g. an extension's spec).",
	"invalid-spec":
		"An OpenAPI document cannot be read or turned into commands (see details).",
	"extension-not-found": "No extension with this name is installed.",
	"extension-exists": "An extension with this name is already installed.",
	"extension-busy":
		"Another c8ctl process is changing this extension (its lock is held).",
	"secret-not-saved":
		'The request succeeded and issued a one-time secret, but it could not be saved to --secret-file (`field: "secret-file"`); the secret cannot be shown again.',
	"login-unavailable":
		"The component offers no user login: it has no usable discovery document, or the URL is wrong (see details.authCode).",
	"login-failed":
		"The browser login did not finish or its token was rejected (see details.authCode).",
	"login-required": "There is no usable login: the user has to log in.",
	"multiple-clients":
		"The component offers several login clients; select one (see details.clients).",
	"multiple-profiles":
		"Several profiles use this URL; select one (see details.profiles).",
	"host-not-allowed":
		"The host may not receive tokens of this issuer (see details.host, details.issuer; details.canTrust: the user can approve it).",
	"insecure-url": "The URL uses http and its host is not a loopback host.",
	"auth-storage-failed":
		"The stored logins cannot be read, written or locked, or are not safe to use (see details.authCode).",
	cancelled: "The call was cancelled through its AbortSignal.",
	unknown: "An unexpected error.",
} as const;

export type C8ctlErrorCode = keyof typeof C8CTL_ERROR_CODES;

export interface C8ctlErrorOptions {
	field?: string;
	problem?: ProblemDetail;
	details?: Record<string, unknown>;
	cause?: unknown;
}

/** Serializable form of a `C8ctlError`, e.g. for `--json` or a host's IPC. */
export interface C8ctlErrorData {
	code: C8ctlErrorCode;
	message: string;
	field?: string;
	problem?: ProblemDetail;
	details?: Record<string, unknown>;
}

export class C8ctlError extends Error {
	readonly code: C8ctlErrorCode;
	readonly field?: string;
	readonly problem?: ProblemDetail;
	readonly details?: Record<string, unknown>;

	constructor(
		code: C8ctlErrorCode,
		message: string,
		options: C8ctlErrorOptions = {},
	) {
		super(message, options.cause === undefined ? {} : { cause: options.cause });
		this.name = "C8ctlError";
		this.code = code;
		this.field = options.field;
		this.problem = options.problem;
		this.details = options.details;
	}

	toJSON(): C8ctlErrorData {
		return {
			code: this.code,
			message: this.message,
			...(this.field === undefined ? {} : { field: this.field }),
			...(this.problem === undefined ? {} : { problem: this.problem }),
			...(this.details === undefined ? {} : { details: this.details }),
		};
	}
}

export function isC8ctlError(error: unknown): error is C8ctlError {
	return error instanceof C8ctlError;
}
