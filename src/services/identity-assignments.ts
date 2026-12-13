/**
 * Identity assignment services: assign a role, user, group or mapping
 * rule to a member (user, group, tenant, mapping rule), and unassign it.
 * Each input names exactly one member, e.g. `{ roleId, user }`.
 */

import {
	GroupId,
	MappingRuleId,
	RoleId,
	TenantId,
	Username,
} from "@camunda8/orchestration-cluster-api";
import type { C8ctlContext, ClientCall, ClusterInput } from "../core/index.ts";
import {
	brandInput,
	C8ctlError,
	clientCall,
	connect,
	sendClientCall,
} from "../core/index.ts";

type Member = "user" | "group" | "tenant" | "mappingRule";

/** The one member an assignment input names. */
function memberOf<M extends Member>(
	input: Partial<Record<M, string>>,
	members: readonly M[],
): { member: M; memberId: string } {
	const given = members.filter((member) => input[member]);
	const member = given[0];
	const memberId = member === undefined ? undefined : input[member];
	if (given.length !== 1 || memberId === undefined) {
		throw new C8ctlError(
			"invalid-input",
			`Exactly one of ${members.join(", ")} is required.`,
			{ field: members[0] },
		);
	}
	return { member, memberId };
}

/**
 * The client call that assigns (or unassigns) `id` of `resource` to (or
 * from) `memberId` of `member`. Each pair is its own SDK operation.
 */
function assignmentRequest(
	verb: "assign" | "unassign",
	resource: "role" | "user" | "group" | "mappingRule",
	id: string,
	member: Member,
	memberId: string,
): ClientCall {
	const assign = verb === "assign";
	switch (`${resource}:${member}`) {
		case "role:user": {
			const input = { roleId: roleId(id), username: username(memberId) };
			return assign
				? clientCall("assignRoleToUser", input)
				: clientCall("unassignRoleFromUser", input);
		}
		case "role:group": {
			const input = { roleId: roleId(id), groupId: groupId(memberId) };
			return assign
				? clientCall("assignRoleToGroup", input)
				: clientCall("unassignRoleFromGroup", input);
		}
		case "role:tenant": {
			const input = { tenantId: tenantId(memberId), roleId: roleId(id) };
			return assign
				? clientCall("assignRoleToTenant", input)
				: clientCall("unassignRoleFromTenant", input);
		}
		case "role:mappingRule": {
			const input = {
				roleId: roleId(id),
				mappingRuleId: mappingRuleId(memberId),
			};
			return assign
				? clientCall("assignRoleToMappingRule", input)
				: clientCall("unassignRoleFromMappingRule", input);
		}
		case "user:group": {
			const input = { groupId: groupId(memberId), username: userKey(id) };
			return assign
				? clientCall("assignUserToGroup", input)
				: clientCall("unassignUserFromGroup", input);
		}
		case "user:tenant": {
			const input = { tenantId: tenantId(memberId), username: userKey(id) };
			return assign
				? clientCall("assignUserToTenant", input)
				: clientCall("unassignUserFromTenant", input);
		}
		case "group:tenant": {
			const input = { tenantId: tenantId(memberId), groupId: groupKey(id) };
			return assign
				? clientCall("assignGroupToTenant", input)
				: clientCall("unassignGroupFromTenant", input);
		}
		case "mappingRule:group": {
			const input = {
				groupId: groupId(memberId),
				mappingRuleId: mappingRuleKey(id),
			};
			return assign
				? clientCall("assignMappingRuleToGroup", input)
				: clientCall("unassignMappingRuleFromGroup", input);
		}
		case "mappingRule:tenant": {
			const input = {
				tenantId: tenantId(memberId),
				mappingRuleId: mappingRuleKey(id),
			};
			return assign
				? clientCall("assignMappingRuleToTenant", input)
				: clientCall("unassignMappingRuleFromTenant", input);
		}
		default:
			throw new C8ctlError(
				"invalid-input",
				`Cannot ${verb} a ${resource} ${assign ? "to" : "from"} a ${member}.`,
				{ field: member },
			);
	}
}

// The assigned resource's own id, with its input field name.
const roleId = (value: string) =>
	brandInput("roleId", value, RoleId.assumeExists);
const userKey = (value: string) =>
	brandInput("username", value, Username.assumeExists);
const groupKey = (value: string) =>
	brandInput("groupId", value, GroupId.assumeExists);
const mappingRuleKey = (value: string) =>
	brandInput("mappingRuleId", value, MappingRuleId.assumeExists);

// The member's id, with its input field name.
const username = (value: string) =>
	brandInput("user", value, Username.assumeExists);
const groupId = (value: string) =>
	brandInput("group", value, GroupId.assumeExists);
const tenantId = (value: string) =>
	brandInput("tenant", value, TenantId.assumeExists);
const mappingRuleId = (value: string) =>
	brandInput("mappingRule", value, MappingRuleId.assumeExists);

// ─── role ────────────────────────────────────────────────────────────────────

const ROLE_MEMBERS = ["user", "group", "tenant", "mappingRule"] as const;

/** A role and the one member it is assigned to (or unassigned from). */
export interface RoleAssignmentInput {
	roleId: string;
	user?: string;
	group?: string;
	tenant?: string;
	mappingRule?: string;
}

export function assignRoleRequest(input: RoleAssignmentInput) {
	const { member, memberId } = memberOf(input, ROLE_MEMBERS);
	return assignmentRequest("assign", "role", input.roleId, member, memberId);
}

export async function assignRole(
	input: RoleAssignmentInput & ClusterInput,
	ctx: C8ctlContext = {},
): Promise<{ roleId: string }> {
	const { client } = connect(input.target, ctx);
	await sendClientCall(client, assignRoleRequest(input), ctx);
	return { roleId: input.roleId };
}

export function unassignRoleRequest(input: RoleAssignmentInput) {
	const { member, memberId } = memberOf(input, ROLE_MEMBERS);
	return assignmentRequest("unassign", "role", input.roleId, member, memberId);
}

export async function unassignRole(
	input: RoleAssignmentInput & ClusterInput,
	ctx: C8ctlContext = {},
): Promise<{ roleId: string }> {
	const { client } = connect(input.target, ctx);
	await sendClientCall(client, unassignRoleRequest(input), ctx);
	return { roleId: input.roleId };
}

// ─── user ────────────────────────────────────────────────────────────────────

const USER_MEMBERS = ["group", "tenant"] as const;

/** A user and the one group or tenant it is assigned to. */
export interface UserAssignmentInput {
	username: string;
	group?: string;
	tenant?: string;
}

export function assignUserRequest(input: UserAssignmentInput) {
	const { member, memberId } = memberOf(input, USER_MEMBERS);
	return assignmentRequest("assign", "user", input.username, member, memberId);
}

export async function assignUser(
	input: UserAssignmentInput & ClusterInput,
	ctx: C8ctlContext = {},
): Promise<{ username: string }> {
	const { client } = connect(input.target, ctx);
	await sendClientCall(client, assignUserRequest(input), ctx);
	return { username: input.username };
}

export function unassignUserRequest(input: UserAssignmentInput) {
	const { member, memberId } = memberOf(input, USER_MEMBERS);
	return assignmentRequest(
		"unassign",
		"user",
		input.username,
		member,
		memberId,
	);
}

export async function unassignUser(
	input: UserAssignmentInput & ClusterInput,
	ctx: C8ctlContext = {},
): Promise<{ username: string }> {
	const { client } = connect(input.target, ctx);
	await sendClientCall(client, unassignUserRequest(input), ctx);
	return { username: input.username };
}

// ─── group ───────────────────────────────────────────────────────────────────

const GROUP_MEMBERS = ["tenant"] as const;

/** A group and the tenant it is assigned to. */
export interface GroupAssignmentInput {
	groupId: string;
	tenant?: string;
}

export function assignGroupRequest(input: GroupAssignmentInput) {
	const { member, memberId } = memberOf(input, GROUP_MEMBERS);
	return assignmentRequest("assign", "group", input.groupId, member, memberId);
}

export async function assignGroup(
	input: GroupAssignmentInput & ClusterInput,
	ctx: C8ctlContext = {},
): Promise<{ groupId: string }> {
	const { client } = connect(input.target, ctx);
	await sendClientCall(client, assignGroupRequest(input), ctx);
	return { groupId: input.groupId };
}

export function unassignGroupRequest(input: GroupAssignmentInput) {
	const { member, memberId } = memberOf(input, GROUP_MEMBERS);
	return assignmentRequest(
		"unassign",
		"group",
		input.groupId,
		member,
		memberId,
	);
}

export async function unassignGroup(
	input: GroupAssignmentInput & ClusterInput,
	ctx: C8ctlContext = {},
): Promise<{ groupId: string }> {
	const { client } = connect(input.target, ctx);
	await sendClientCall(client, unassignGroupRequest(input), ctx);
	return { groupId: input.groupId };
}

// ─── mapping rule ────────────────────────────────────────────────────────────

const MAPPING_RULE_MEMBERS = ["group", "tenant"] as const;

/** A mapping rule and the one group or tenant it is assigned to. */
export interface MappingRuleAssignmentInput {
	mappingRuleId: string;
	group?: string;
	tenant?: string;
}

export function assignMappingRuleRequest(input: MappingRuleAssignmentInput) {
	const { member, memberId } = memberOf(input, MAPPING_RULE_MEMBERS);
	return assignmentRequest(
		"assign",
		"mappingRule",
		input.mappingRuleId,
		member,
		memberId,
	);
}

export async function assignMappingRule(
	input: MappingRuleAssignmentInput & ClusterInput,
	ctx: C8ctlContext = {},
): Promise<{ mappingRuleId: string }> {
	const { client } = connect(input.target, ctx);
	await sendClientCall(client, assignMappingRuleRequest(input), ctx);
	return { mappingRuleId: input.mappingRuleId };
}

export function unassignMappingRuleRequest(input: MappingRuleAssignmentInput) {
	const { member, memberId } = memberOf(input, MAPPING_RULE_MEMBERS);
	return assignmentRequest(
		"unassign",
		"mappingRule",
		input.mappingRuleId,
		member,
		memberId,
	);
}

export async function unassignMappingRule(
	input: MappingRuleAssignmentInput & ClusterInput,
	ctx: C8ctlContext = {},
): Promise<{ mappingRuleId: string }> {
	const { client } = connect(input.target, ctx);
	await sendClientCall(client, unassignMappingRuleRequest(input), ctx);
	return { mappingRuleId: input.mappingRuleId };
}
