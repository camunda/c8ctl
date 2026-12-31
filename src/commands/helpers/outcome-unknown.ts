/**
 * CLI wording for an `outcome-unknown` error: a create was sent, but the
 * cluster's answer was lost, so it may have been applied. Each command says
 * how to check before retrying.
 */

import { isC8ctlError } from "../../core/index.ts";

/** The first line of every outcome-unknown hint. */
export const OUTCOME_UNKNOWN_HINT =
	"The request may have been applied: it reached the cluster, but its answer was lost.";

/**
 * An `errorHints` function that prints `check` (how to find out whether
 * the request was applied) for an `outcome-unknown` error.
 */
export function outcomeUnknownHints(
	check: string,
): (error: unknown) => string[] | undefined {
	return (error) =>
		isC8ctlError(error) && error.code === "outcome-unknown"
			? [OUTCOME_UNKNOWN_HINT, check]
			: undefined;
}

export const DEPLOY_OUTCOME_CHECK =
	"Before you deploy again, check the deployed definitions, e.g. `c8ctl list pd --bpmnProcessId=<process id>`.";

export const RUN_OUTCOME_CHECK =
	"Before you run it again, check whether the deployment and the process instance exist, e.g. `c8ctl list pd --bpmnProcessId=<process id>` and `c8ctl list pi --state=any --bpmnProcessId=<process id>`.";

export const CREATE_INSTANCE_OUTCOME_CHECK =
	"Before you create it again, search for the process instance, e.g. `c8ctl list pi --state=any --bpmnProcessId=<process id>`.";

export const PUBLISH_MESSAGE_OUTCOME_CHECK =
	"Publishing again may deliver the message twice: this publication carried no message ID, so the cluster cannot recognise a retry. Before you publish again, check whether the message was correlated (e.g. `c8ctl list pi --state=any --bpmnProcessId=<process id>`). To make future publications safe to retry, give them a message ID (`messageId`, e.g. through `c8ctl cluster-api`) from the first attempt, and retry within their `timeToLive`.";
