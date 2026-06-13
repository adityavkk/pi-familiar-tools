import { existsSync, readFileSync } from "node:fs";
import { homedir } from "node:os";
import { join } from "node:path";
import type { Model } from "./tools/pi-compat";

export const MODEL_PROFILES_PROVIDER = "profiles";
const MODEL_PROFILES_FILENAME = "model-profiles.json";
const MODEL_PROFILES_STATE_CUSTOM_TYPE = "model-profiles-state";
const MODEL_PROFILES_RUNTIME_STATE_CUSTOM_TYPE = "model-profiles-runtime-state";

export interface SessionEntryLike {
	type: string;
	customType?: string;
	data?: unknown;
}

type ModelProfilesThinkingLevel = "off" | "minimal" | "low" | "medium" | "high" | "xhigh";

interface ModelRoleTarget {
	provider?: string;
	model?: string;
	thinkingLevel?: ModelProfilesThinkingLevel;
}

interface ModelRoleConfig {
	provider?: string;
	model?: string;
	thinkingLevel?: ModelProfilesThinkingLevel;
	targets?: ModelRoleTarget[];
	fallback?: string[];
}

interface ModelProfileConfig {
	defaultRole?: string;
	roles: Record<string, ModelRoleConfig>;
}

interface ModelProfilesConfig {
	activeProfile?: string;
	profiles: Record<string, ModelProfileConfig>;
}

interface ModelProfilesState {
	activeProfile?: string;
	activeRole?: string;
}

interface RuntimeSelectionState {
	cursor?: number;
	lastWinner?: ModelRoleTarget;
}

interface RuntimeState {
	selections: Record<string, RuntimeSelectionState>;
}

interface ModelRegistryLike {
	find(provider: string, modelId: string): Model<any> | undefined;
	getApiKeyAndHeaders(model: Model<any>): Promise<{ ok: true } | { ok: false; error: string }>;
}

export interface SyntheticProfileModelSelection {
	profile: string;
	role: string;
}

export interface ResolveModelRoleInput {
	modelRegistry: ModelRegistryLike;
	config: ModelProfilesConfig;
	state?: ModelProfilesState;
	profile: { value: string; source: "session" };
	role: { value: string; source: "session" };
}

export interface ResolvedRoleCandidate {
	model: Model<any>;
	ref: Required<Pick<ModelRoleTarget, "provider" | "model">> & ModelRoleTarget;
	matchedRole?: string;
}

export interface ResolvedRoleResult {
	model: Model<any>;
	candidates: ResolvedRoleCandidate[];
}

function isRecord(value: unknown): value is Record<string, unknown> {
	return !!value && typeof value === "object" && !Array.isArray(value);
}

function normalizeString(value: unknown): string | undefined {
	if (typeof value !== "string") return undefined;
	const normalized = value.trim();
	return normalized.length > 0 ? normalized : undefined;
}

function normalizeStringArray(value: unknown): string[] | undefined {
	if (!Array.isArray(value)) return undefined;
	const normalized = value.map(normalizeString).filter((item): item is string => !!item);
	return normalized.length > 0 ? [...new Set(normalized)] : undefined;
}

function normalizeRoleTarget(value: unknown): ModelRoleTarget | undefined {
	if (!isRecord(value)) return undefined;
	const provider = normalizeString(value.provider);
	const model = normalizeString(value.model);
	const thinkingLevel = normalizeString(value.thinkingLevel) as ModelProfilesThinkingLevel | undefined;
	if (!provider && !model && !thinkingLevel) return undefined;
	return { provider, model, thinkingLevel };
}

function normalizeRoleTargets(value: unknown): ModelRoleTarget[] | undefined {
	if (!Array.isArray(value)) return undefined;
	const targets = value
		.map(normalizeRoleTarget)
		.filter((target): target is Required<Pick<ModelRoleTarget, "provider" | "model">> & ModelRoleTarget => !!target?.provider && !!target.model);
	return targets.length > 0 ? targets : undefined;
}

function normalizeRoleConfig(value: unknown): ModelRoleConfig | undefined {
	if (!isRecord(value)) return undefined;
	const role: ModelRoleConfig = {
		provider: normalizeString(value.provider),
		model: normalizeString(value.model),
		thinkingLevel: normalizeString(value.thinkingLevel) as ModelProfilesThinkingLevel | undefined,
		targets: normalizeRoleTargets(value.targets),
		fallback: normalizeStringArray(value.fallback),
	};
	return role.provider || role.model || role.targets || role.fallback ? role : undefined;
}

function normalizeRoles(value: unknown): Record<string, ModelRoleConfig> {
	if (!isRecord(value)) return {};
	const roles: Record<string, ModelRoleConfig> = {};
	for (const [rawName, rawRole] of Object.entries(value)) {
		const name = normalizeString(rawName);
		const role = normalizeRoleConfig(rawRole);
		if (name && role) roles[name] = role;
	}
	return roles;
}

function normalizeProfileConfig(value: unknown): ModelProfileConfig | undefined {
	if (!isRecord(value)) return undefined;
	return {
		defaultRole: normalizeString(value.defaultRole),
		roles: normalizeRoles(value.roles),
	};
}

function normalizeModelProfilesConfig(input: unknown): ModelProfilesConfig {
	if (!isRecord(input)) return { profiles: {} };
	const profiles: Record<string, ModelProfileConfig> = {};
	if (isRecord(input.profiles)) {
		for (const [rawName, rawProfile] of Object.entries(input.profiles)) {
			const name = normalizeString(rawName);
			const profile = normalizeProfileConfig(rawProfile);
			if (name && profile) profiles[name] = profile;
		}
	}
	return {
		activeProfile: normalizeString(input.activeProfile),
		profiles,
	};
}

function mergeRoleConfig(base?: ModelRoleConfig, override?: ModelRoleConfig): ModelRoleConfig {
	return {
		provider: override?.provider ?? base?.provider,
		model: override?.model ?? base?.model,
		thinkingLevel: override?.thinkingLevel ?? base?.thinkingLevel,
		targets: override?.targets ?? base?.targets,
		fallback: override?.fallback ?? base?.fallback,
	};
}

function mergeProfileConfig(base?: ModelProfileConfig, override?: ModelProfileConfig): ModelProfileConfig {
	const roles: Record<string, ModelRoleConfig> = {};
	for (const roleName of new Set([...Object.keys(base?.roles ?? {}), ...Object.keys(override?.roles ?? {})])) {
		roles[roleName] = mergeRoleConfig(base?.roles[roleName], override?.roles[roleName]);
	}
	return {
		defaultRole: override?.defaultRole ?? base?.defaultRole,
		roles,
	};
}

function mergeModelProfilesConfig(base: ModelProfilesConfig, override: ModelProfilesConfig): ModelProfilesConfig {
	const profiles: Record<string, ModelProfileConfig> = {};
	for (const profileName of new Set([...Object.keys(base.profiles), ...Object.keys(override.profiles)])) {
		profiles[profileName] = mergeProfileConfig(base.profiles[profileName], override.profiles[profileName]);
	}
	return {
		activeProfile: override.activeProfile ?? base.activeProfile,
		profiles,
	};
}

function readConfigFile(path: string): ModelProfilesConfig {
	if (!existsSync(path)) return { profiles: {} };
	try {
		return normalizeModelProfilesConfig(JSON.parse(readFileSync(path, "utf-8")));
	} catch {
		return { profiles: {} };
	}
}

export function loadModelProfilesConfig(cwd: string): { mergedConfig: ModelProfilesConfig } {
	const globalPath = join(homedir(), ".pi", "agent", MODEL_PROFILES_FILENAME);
	const projectPath = join(cwd, ".pi", MODEL_PROFILES_FILENAME);
	return {
		mergedConfig: mergeModelProfilesConfig(readConfigFile(globalPath), readConfigFile(projectPath)),
	};
}

export function parseSyntheticProfileModelId(id: string): SyntheticProfileModelSelection | null {
	const separatorIndex = id.indexOf(":");
	if (separatorIndex <= 0 || separatorIndex >= id.length - 1) return null;
	const profile = normalizeString(id.slice(0, separatorIndex));
	const role = normalizeString(id.slice(separatorIndex + 1));
	return profile && role ? { profile, role } : null;
}

function normalizeModelProfilesState(input: unknown): ModelProfilesState {
	if (!isRecord(input)) return {};
	return {
		activeProfile: normalizeString(input.activeProfile),
		activeRole: normalizeString(input.activeRole),
	};
}

export function readModelProfilesState(entries: ReadonlyArray<SessionEntryLike>): ModelProfilesState {
	for (let i = entries.length - 1; i >= 0; i--) {
		const entry = entries[i];
		if (entry?.type === "custom" && entry.customType === MODEL_PROFILES_STATE_CUSTOM_TYPE) {
			return normalizeModelProfilesState(entry.data);
		}
	}
	return {};
}

function normalizeRuntimeSelectionState(value: unknown): RuntimeSelectionState | undefined {
	if (!isRecord(value)) return undefined;
	const cursor = typeof value.cursor === "number" && Number.isInteger(value.cursor) && value.cursor >= 0 ? value.cursor : undefined;
	const lastWinner = normalizeRoleTarget(value.lastWinner);
	return {
		cursor,
		lastWinner: lastWinner?.provider && lastWinner.model ? lastWinner : undefined,
	};
}

export function readModelProfilesRuntimeState(entries: ReadonlyArray<SessionEntryLike>): RuntimeState {
	for (let i = entries.length - 1; i >= 0; i--) {
		const entry = entries[i];
		if (entry?.type !== "custom" || entry.customType !== MODEL_PROFILES_RUNTIME_STATE_CUSTOM_TYPE) continue;
		if (!isRecord(entry.data) || !isRecord(entry.data.selections)) return { selections: {} };
		const selections: RuntimeState["selections"] = {};
		for (const [key, value] of Object.entries(entry.data.selections)) {
			const selection = normalizeRuntimeSelectionState(value);
			if (selection) selections[key] = selection;
		}
		return { selections };
	}
	return { selections: {} };
}

export function getModelProfilesSelectionKey(profile: string | undefined, role: string | undefined): string | undefined {
	return profile && role ? `${profile}:${role}` : undefined;
}

function expandRoleCandidates(profile: ModelProfileConfig, roleName: string): string[] {
	const ordered: string[] = [];
	const visiting = new Set<string>();
	const visited = new Set<string>();
	const visit = (nextRoleName: string) => {
		if (visited.has(nextRoleName) || visiting.has(nextRoleName)) return;
		visiting.add(nextRoleName);
		visited.add(nextRoleName);
		ordered.push(nextRoleName);
		for (const fallback of profile.roles[nextRoleName]?.fallback ?? []) visit(fallback);
		visiting.delete(nextRoleName);
	};
	visit(roleName);
	return ordered;
}

function roleTargets(role: ModelRoleConfig | undefined): Array<Required<Pick<ModelRoleTarget, "provider" | "model">> & ModelRoleTarget> {
	if (!role) return [];
	if (role.targets?.length) {
		return role.targets.filter((target): target is Required<Pick<ModelRoleTarget, "provider" | "model">> & ModelRoleTarget => !!target.provider && !!target.model);
	}
	if (role.provider && role.model) return [{ provider: role.provider, model: role.model, thinkingLevel: role.thinkingLevel }];
	return [];
}

export async function resolveModelRole(input: ResolveModelRoleInput): Promise<ResolvedRoleResult | null> {
	const profile = input.config.profiles[input.profile.value];
	if (!profile) return null;
	const roleNames = expandRoleCandidates(profile, input.role.value);
	const candidates: ResolvedRoleCandidate[] = [];
	for (const roleName of roleNames) {
		for (const target of roleTargets(profile.roles[roleName])) {
			const model = input.modelRegistry.find(target.provider, target.model);
			if (!model) continue;
			const auth = await input.modelRegistry.getApiKeyAndHeaders(model);
			if (!auth.ok) continue;
			candidates.push({ model, ref: target, matchedRole: roleName });
		}
	}
	return candidates[0] ? { model: candidates[0].model, candidates } : null;
}
