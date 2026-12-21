import type { ProviderApprovalDecision, ProviderApprovalOption } from "@t3tools/contracts";
import * as Schema from "effect/Schema";
import type * as EffectCodexSchema from "effect-codex-app-server/schema";

const NullableMcpElicitationString = Schema.NullOr(Schema.String);
const McpElicitationMetadata = Schema.Struct({
  app: Schema.optionalKey(NullableMcpElicitationString),
  app_name: Schema.optionalKey(NullableMcpElicitationString),
  appName: Schema.optionalKey(NullableMcpElicitationString),
  connector_name: Schema.optionalKey(NullableMcpElicitationString),
  connectorName: Schema.optionalKey(NullableMcpElicitationString),
  allowPersistentApproval: Schema.optionalKey(Schema.NullOr(Schema.Boolean)),
  persist: Schema.optionalKey(
    Schema.NullOr(Schema.Union([Schema.String, Schema.Array(Schema.String)])),
  ),
  target: Schema.optionalKey(
    Schema.NullOr(
      Schema.Struct({
        app: Schema.optionalKey(NullableMcpElicitationString),
        name: Schema.optionalKey(NullableMcpElicitationString),
      }),
    ),
  ),
  tool_params: Schema.optionalKey(
    Schema.NullOr(
      Schema.Struct({
        app: Schema.optionalKey(NullableMcpElicitationString),
        app_name: Schema.optionalKey(NullableMcpElicitationString),
      }),
    ),
  ),
});
const CodexMcpToolApprovalMetadata = Schema.Struct({
  codex_approval_kind: Schema.Literal("mcp_tool_call"),
  tool_name: Schema.String.check(Schema.isPattern(/^[a-zA-Z0-9_-]{1,128}$/)),
  persist: Schema.Array(Schema.String),
});
const isCodexMcpToolApprovalMetadata = Schema.is(CodexMcpToolApprovalMetadata);
const McpElicitationFormField = Schema.Struct({
  type: Schema.optionalKey(NullableMcpElicitationString),
  title: Schema.optionalKey(NullableMcpElicitationString),
  description: Schema.optionalKey(NullableMcpElicitationString),
  default: Schema.optionalKey(Schema.Json),
  enum: Schema.optionalKey(Schema.NullOr(Schema.Array(Schema.String))),
  enumNames: Schema.optionalKey(Schema.NullOr(Schema.Array(Schema.String))),
  oneOf: Schema.optionalKey(
    Schema.NullOr(
      Schema.Array(
        Schema.Struct({
          const: Schema.String,
          title: Schema.optionalKey(NullableMcpElicitationString),
        }),
      ),
    ),
  ),
});
const McpElicitationForm = Schema.Struct({
  properties: Schema.optionalKey(Schema.Record(Schema.String, McpElicitationFormField)),
  required: Schema.optionalKey(Schema.NullOr(Schema.Array(Schema.String))),
});
const isMcpElicitationMetadata = Schema.is(McpElicitationMetadata);
const isMcpElicitationForm = Schema.is(McpElicitationForm);

type McpElicitationPersistenceDecision = Extract<
  ProviderApprovalDecision,
  "acceptForSession" | "acceptAlways"
>;

function mcpElicitationPersistenceDecision(
  value: string,
): McpElicitationPersistenceDecision | null {
  const normalized = value.toLowerCase();
  if (normalized.includes("session")) return "acceptForSession";
  if (
    normalized.includes("always") ||
    normalized.includes("permanent") ||
    normalized.includes("forever") ||
    normalized.includes("persistent")
  ) {
    return "acceptAlways";
  }
  return null;
}

// Claude hands over the same MCP request with its own envelope; these are the
// only fields the response is built from.
type McpElicitationResponseInput = {
  readonly mode: string;
  readonly requestedSchema?: unknown;
  readonly _meta?: unknown;
};

function mcpElicitationFormFields(payload: McpElicitationResponseInput) {
  if (payload.mode === "url" || !isMcpElicitationForm(payload.requestedSchema)) {
    return undefined;
  }
  return payload.requestedSchema;
}

function mcpElicitationFieldOptions(field: typeof McpElicitationFormField.Type) {
  if (field.oneOf) {
    return field.oneOf.map((option) => ({ value: option.const, label: option.title }));
  }
  return (field.enum ?? []).map((value, index) => ({
    value,
    label: field.enumNames?.[index],
  }));
}

const MCP_ELICITATION_ONCE_APPROVAL =
  /^(?:once|accept|approve|allow)(?:[_\s-]*(?:once(?:[_\s-]*only)?|this[_\s-]*time))?$/i;

function isMcpElicitationPersistenceField(
  key: string,
  field: typeof McpElicitationFormField.Type,
): boolean {
  return (
    mcpElicitationPersistenceDecision(key) !== null ||
    key.toLowerCase() === "persist" ||
    mcpElicitationPersistenceDecision(field.title ?? "") !== null ||
    mcpElicitationPersistenceDecision(field.description ?? "") !== null
  );
}

export function describeMcpElicitation(
  payload: EffectCodexSchema.McpServerElicitationRequestParams,
): { readonly appName: string; readonly options: ReadonlyArray<ProviderApprovalOption> } {
  const metadata = isMcpElicitationMetadata(payload._meta) ? payload._meta : undefined;
  const appName =
    metadata?.app_name ??
    metadata?.appName ??
    metadata?.app ??
    metadata?.target?.app ??
    metadata?.target?.name ??
    metadata?.tool_params?.app_name ??
    metadata?.tool_params?.app ??
    payload.message.match(/^Allow ChatGPT to use (.+?)\?$/i)?.[1] ??
    metadata?.connector_name ??
    metadata?.connectorName ??
    payload.serverName;
  const persistenceOptions = new Map<McpElicitationPersistenceDecision, string>();
  const persist = metadata?.persist;
  for (const value of typeof persist === "string" ? [persist] : (persist ?? [])) {
    const decision = mcpElicitationPersistenceDecision(value);
    if (decision) persistenceOptions.set(decision, "");
  }
  if (metadata?.allowPersistentApproval) {
    persistenceOptions.set("acceptAlways", "");
  }

  const form = mcpElicitationFormFields(payload);
  for (const [key, field] of Object.entries(form?.properties ?? {})) {
    for (const option of mcpElicitationFieldOptions(field)) {
      const decision = optionPersistenceDecision(option.value);
      if (decision) persistenceOptions.set(decision, option.label ?? "");
    }
    if (field.type === "boolean" && isBooleanPersistenceField(key, field, metadata)) {
      persistenceOptions.set("acceptAlways", field.title ?? "");
    }
  }

  return {
    appName,
    options: [
      { decision: "cancel", label: "Cancel" },
      { decision: "decline", label: "Decline" },
      ...(persistenceOptions.has("acceptForSession") &&
      toMcpElicitationResponse(payload, "acceptForSession").action === "accept"
        ? [
            {
              decision: "acceptForSession" as const,
              label: persistenceOptions.get("acceptForSession") || "Always allow this session",
            },
          ]
        : []),
      ...(persistenceOptions.has("acceptAlways") &&
      toMcpElicitationResponse(payload, "acceptAlways").action === "accept"
        ? [
            {
              decision: "acceptAlways" as const,
              label: persistenceOptions.get("acceptAlways") || "Always allow",
            },
          ]
        : []),
      { decision: "accept", label: "Approve" },
    ],
  };
}

// A form is consent-shaped when it has no fields, or every field only grants approval and
// Approve alone can answer it. A field grants approval when its key or title says so, or the
// server declared approval metadata, and its values are exact approval, persistence or refusal
// tokens. Anything else asks the person something the approval card cannot carry.
export function isConsentShapedMcpElicitation(payload: McpElicitationResponseInput): boolean {
  if (payload.mode === "url") return true;
  const schema = payload.requestedSchema;
  if (typeof schema !== "object" || schema === null) return true;
  const properties: unknown = Reflect.get(schema, "properties");
  if (properties === undefined || properties === null) return true;
  if (typeof properties !== "object" || Array.isArray(properties)) return false;
  if (Object.keys(properties).length === 0) return true;
  const form = mcpElicitationFormFields(payload);
  if (form === undefined) return false;
  const metadata = isMcpElicitationMetadata(payload._meta) ? payload._meta : undefined;
  return (
    Object.entries(form.properties ?? {}).every(([key, field]) => {
      const options = mcpElicitationFieldOptions(field);
      return options.length > 0
        ? isApprovalSignalled(key, field, metadata) &&
            options.every((option) => approvalChoiceKind(option.value) !== undefined)
        : field.type === "boolean" && isBooleanPersistenceField(key, field, metadata);
    }) && toMcpElicitationResponse(payload, "accept").action === "accept"
  );
}

// The strongest persistence an approval field's chosen value asks for, so a form that mixes
// approval with questions still carries what the person granted.
export function chosenMcpElicitationPersistence(
  payload: McpElicitationResponseInput,
  content: Readonly<Record<string, unknown>>,
): "session" | "always" | undefined {
  const form = mcpElicitationFormFields(payload);
  const metadata = isMcpElicitationMetadata(payload._meta) ? payload._meta : undefined;
  let chosen: "session" | "always" | undefined;
  for (const [key, field] of Object.entries(form?.properties ?? {})) {
    const value = content[key];
    if (
      typeof value !== "string" ||
      mcpElicitationFieldOptions(field).length === 0 ||
      !isApprovalSignalled(key, field, metadata)
    ) {
      continue;
    }
    const kind = approvalChoiceKind(value);
    if (kind === "always") return "always";
    if (kind === "session") chosen = "session";
  }
  return chosen;
}

export function persistableCodexMcpTool(
  payload: EffectCodexSchema.McpServerElicitationRequestParams,
): string | undefined {
  const metadata = payload._meta;
  const form = mcpElicitationFormFields(payload);
  if (
    !isCodexMcpToolApprovalMetadata(metadata) ||
    !metadata.persist.includes("always") ||
    form === undefined ||
    Object.keys(form.properties ?? {}).length !== 0 ||
    (form.required?.length ?? 0) !== 0
  ) {
    return undefined;
  }
  return metadata.tool_name;
}

// The Claude SDK drops the server's `_meta.persist`, so the schema is the only session signal it passes on.
// Fail closed: require either a bare session-scope token or an explicit approving word with no negation.
const SESSION_SCOPE_WORDS = new Set([
  "current",
  "during",
  "entire",
  "for",
  "in",
  "only",
  "session",
  "the",
  "this",
  "whole",
]);

const APPROVING_CHOICE_WORDS = new Set([
  "accept",
  "accepted",
  "allow",
  "allowed",
  "approve",
  "approved",
  "enable",
  "enabled",
  "grant",
  "granted",
  "ok",
  "permit",
  "permitted",
  "persist",
  "remember",
  "trust",
  "trusted",
  "unblock",
  "unblocked",
  "yes",
]);

const NEGATED_CHOICE_WORDS = new Set([
  "ban",
  "banned",
  "block",
  "blocked",
  "cancel",
  "canceled",
  "cancelled",
  "cannot",
  "cant",
  "decline",
  "declined",
  "deny",
  "denied",
  "disable",
  "disabled",
  "disallow",
  "disallowed",
  "dismiss",
  "dismissed",
  "dont",
  "forbid",
  "forbidden",
  "never",
  "no",
  "not",
  "prevent",
  "prevented",
  "prohibit",
  "prohibited",
  "refuse",
  "refused",
  "reject",
  "rejected",
  "revoke",
  "revoked",
  "skip",
  "skipped",
  "stop",
  "wont",
]);

// Whole words only, camelCase split first, so "unblock" is not read as a denial.
function isApprovingSessionChoice(value: string): boolean {
  if (mcpElicitationPersistenceDecision(value) !== "acceptForSession") return false;
  const words = value
    .replace(/['’]/g, "")
    .replace(/([a-z])([A-Z])/g, "$1 $2")
    .toLowerCase()
    .split(/[^a-z]+/)
    .filter((word) => word.length > 0);
  if (words.length === 0 || words.some((word) => NEGATED_CHOICE_WORDS.has(word))) {
    return false;
  }
  return (
    words.every((word) => SESSION_SCOPE_WORDS.has(word)) ||
    words.some((word) => APPROVING_CHOICE_WORDS.has(word))
  );
}

const ALWAYS_WORDS = new Set([
  "always",
  "forever",
  "permanent",
  "permanently",
  "persistent",
  "persist",
]);
const ALWAYS_FILLER_WORDS = new Set([
  "for",
  "ever",
  "all",
  "time",
  "the",
  "this",
  "from",
  "now",
  "on",
]);
const REFUSAL_VALUES = new Set([
  "deny",
  "decline",
  "reject",
  "refuse",
  "cancel",
  "dismiss",
  "no",
  "never",
  "block",
]);
const APPROVAL_SIGNAL_WORDS = new Set([
  "approval",
  "approve",
  "approved",
  "permission",
  "permissions",
  "consent",
  "grant",
  "authorize",
  "authorization",
  "allow",
  "allowed",
  "persist",
  "persistence",
  "remember",
  "access",
  "trust",
]);
const PERSISTENCE_KEYS = new Set([
  "persist",
  "persistent",
  "persistence",
  "always",
  "alwaysallow",
  "allowalways",
  "remember",
  "rememberchoice",
]);

function choiceWords(value: string): ReadonlyArray<string> {
  return value
    .replace(/['’]/g, "")
    .replace(/([a-z])([A-Z])/g, "$1 $2")
    .toLowerCase()
    .split(/[^a-z]+/)
    .filter((word) => word.length > 0);
}

type ApprovalChoiceKind = "once" | "session" | "always" | "refusal";

// Whole values only: `sessionStorage` and `deny_for_session` are not approval choices.
function approvalChoiceKind(value: string): ApprovalChoiceKind | undefined {
  const trimmed = value.trim();
  if (REFUSAL_VALUES.has(trimmed.toLowerCase())) return "refusal";
  if (MCP_ELICITATION_ONCE_APPROVAL.test(trimmed)) return "once";
  const words = choiceWords(trimmed);
  if (words.length === 0 || words.some((word) => NEGATED_CHOICE_WORDS.has(word))) {
    return undefined;
  }
  if (
    words.includes("session") &&
    words.every(
      (word) =>
        word === "session" || SESSION_SCOPE_WORDS.has(word) || APPROVING_CHOICE_WORDS.has(word),
    )
  ) {
    return "session";
  }
  if (
    words.some((word) => ALWAYS_WORDS.has(word)) &&
    words.every(
      (word) =>
        ALWAYS_WORDS.has(word) || ALWAYS_FILLER_WORDS.has(word) || APPROVING_CHOICE_WORDS.has(word),
    )
  ) {
    return "always";
  }
  return undefined;
}

function optionPersistenceDecision(value: string): McpElicitationPersistenceDecision | null {
  const kind = approvalChoiceKind(value);
  return kind === "session" ? "acceptForSession" : kind === "always" ? "acceptAlways" : null;
}

function hasApprovalMetadata(metadata: typeof McpElicitationMetadata.Type | undefined): boolean {
  return (
    metadata !== undefined &&
    ((metadata.persist ?? undefined) !== undefined || metadata.allowPersistentApproval === true)
  );
}

function isApprovalSignalled(
  key: string,
  field: typeof McpElicitationFormField.Type,
  metadata: typeof McpElicitationMetadata.Type | undefined,
): boolean {
  return (
    hasApprovalMetadata(metadata) ||
    [key, field.title ?? ""].some((text) =>
      choiceWords(text).some((word) => APPROVAL_SIGNAL_WORDS.has(word)),
    )
  );
}

// A boolean grants persistence by an exact key, or by the loose wording once the server
// declares the request an approval; "Reset the session?" is not one.
function isBooleanPersistenceField(
  key: string,
  field: typeof McpElicitationFormField.Type,
  metadata: typeof McpElicitationMetadata.Type | undefined,
): boolean {
  return (
    PERSISTENCE_KEYS.has(key.toLowerCase().replace(/[^a-z]/g, "")) ||
    (hasApprovalMetadata(metadata) && isMcpElicitationPersistenceField(key, field))
  );
}

export function mcpElicitationOffersSessionApproval(payload: McpElicitationResponseInput): boolean {
  return Object.values(mcpElicitationFormFields(payload)?.properties ?? {}).some((field) =>
    mcpElicitationFieldOptions(field).some((option) => isApprovingSessionChoice(option.value)),
  );
}

export function toMcpElicitationResponse(
  payload: McpElicitationResponseInput,
  decision: ProviderApprovalDecision,
): EffectCodexSchema.McpServerElicitationRequestResponse {
  if (decision === "decline" || decision === "cancel") {
    return { action: decision };
  }

  // T3 cannot answer these itself. `decline` reads as the user's refusal, and Codex's browser
  // plugin saves it as a thread-wide site denial; `cancel` leaves no saved decision.
  if (payload.mode === "url") {
    return { action: "cancel" };
  }

  const persist =
    decision === "acceptForSession"
      ? "session"
      : decision === "acceptAlways"
        ? "always"
        : undefined;
  const form = mcpElicitationFormFields(payload);
  const metadata = isMcpElicitationMetadata(payload._meta) ? payload._meta : undefined;
  const content: Record<string, Schema.Json> = {};

  for (const [key, field] of Object.entries(form?.properties ?? {})) {
    const options = mcpElicitationFieldOptions(field);
    const chosenOption = options.find((option) =>
      persist
        ? optionPersistenceDecision(option.value) === decision
        : approvalChoiceKind(option.value) === "once",
    );
    if (chosenOption) {
      content[key] = chosenOption.value;
    } else if (field.type === "boolean" && isBooleanPersistenceField(key, field, metadata)) {
      content[key] = decision === "acceptAlways";
    }
  }

  if (form?.required?.some((key) => !Object.hasOwn(content, key))) {
    return { action: "cancel" };
  }

  return {
    action: "accept",
    ...(persist ? { _meta: { persist } } : {}),
    ...(form ? { content } : {}),
  };
}
