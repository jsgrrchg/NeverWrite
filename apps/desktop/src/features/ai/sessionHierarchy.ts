import {
    getSessionPreview,
    getSessionTitleText,
    getSessionUpdatedAt,
} from "./sessionPresentation";
import type { AIChatSession } from "./types";

export interface AiSessionHierarchyGroup {
    root: AIChatSession;
    children: AIChatSession[];
    visibleChildren: AIChatSession[];
    ancestry: ReadonlyMap<string, { parent: AIChatSession; depth: number }>;
    isDetachedAgent: boolean;
    isPinnedRoot: boolean;
    hasOpenSession: boolean;
    latestUpdatedAt: number;
    sessionIds: string[];
}

export interface AiSessionHierarchyResult {
    groups: AiSessionHierarchyGroup[];
    rootSessionIds: string[];
}

export type AiSessionHierarchySiblingComparator = (
    left: AIChatSession,
    right: AIChatSession,
) => number;

interface BuildAiSessionHierarchyGroupsOptions {
    sessions: AIChatSession[];
    normalizedFilter?: string;
    openSessionIds?: ReadonlySet<string>;
    pinnedSessionIds?: ReadonlySet<string>;
    compareSiblings?: AiSessionHierarchySiblingComparator | null;
}

function normalizeSessionRef(value: string | null | undefined) {
    const trimmed = value?.trim();
    return trimmed ? trimmed : null;
}

export function getAiSessionLookupKeys(
    session: Pick<
        AIChatSession,
        "sessionId" | "historySessionId" | "runtimeSessionId"
    >,
) {
    return [
        normalizeSessionRef(session.sessionId),
        normalizeSessionRef(session.historySessionId),
        normalizeSessionRef(session.runtimeSessionId),
    ].filter((key): key is string => Boolean(key));
}

export function isAiSessionChildOfParent(
    parent: AIChatSession,
    candidate: AIChatSession,
) {
    const parentRef = normalizeSessionRef(candidate.parentSessionId);
    if (!parentRef || parent.sessionId === candidate.sessionId) {
        return false;
    }

    return getAiSessionLookupKeys(parent).includes(parentRef);
}

export function countAiSessionChildren(
    parent: AIChatSession,
    sessions: readonly AIChatSession[],
) {
    return sessions.filter((session) =>
        isAiSessionChildOfParent(parent, session),
    ).length;
}

function sessionMatchesFilter(session: AIChatSession, normalizedFilter: string) {
    if (!normalizedFilter) return true;
    const title = getSessionTitleText(session).toLowerCase();
    if (title.includes(normalizedFilter)) return true;
    return getSessionPreview(session).toLowerCase().includes(normalizedFilter);
}

function relationshipCreatesCycle(
    session: AIChatSession,
    parent: AIChatSession,
    lookup: ReadonlyMap<string, AIChatSession>,
) {
    const visited = new Set([session.sessionId]);
    let current: AIChatSession | null = parent;

    while (current) {
        if (visited.has(current.sessionId)) return true;
        visited.add(current.sessionId);

        const parentRef = normalizeSessionRef(current.parentSessionId);
        current = parentRef ? (lookup.get(parentRef) ?? null) : null;
    }

    return false;
}

function compareSessionsByUpdatedAtDesc(
    left: AIChatSession,
    right: AIChatSession,
) {
    return getSessionUpdatedAt(right) - getSessionUpdatedAt(left);
}

export function compareHierarchyGroupsByUpdatedAtDesc(
    left: AiSessionHierarchyGroup,
    right: AiSessionHierarchyGroup,
) {
    return right.latestUpdatedAt - left.latestUpdatedAt;
}

export function buildAiSessionHierarchyGroups({
    sessions,
    normalizedFilter = "",
    openSessionIds = new Set<string>(),
    pinnedSessionIds = new Set<string>(),
    compareSiblings: customCompareSiblings = null,
}: BuildAiSessionHierarchyGroupsOptions): AiSessionHierarchyResult {
    const indexBySessionId = new Map(
        sessions.map((session, index) => [session.sessionId, index] as const),
    );
    const compareSiblings = createSiblingComparator(
        customCompareSiblings,
        indexBySessionId,
    );
    const lookup = new Map<string, AIChatSession>();
    for (const session of sessions) {
        for (const key of getAiSessionLookupKeys(session)) {
            if (!lookup.has(key)) {
                lookup.set(key, session);
            }
        }
    }

    const childrenByParentId = new Map<string, AIChatSession[]>();
    const roots: Array<{ session: AIChatSession; isDetachedAgent: boolean }> =
        [];

    for (const session of sessions) {
        const parentRef = normalizeSessionRef(session.parentSessionId);
        const parent = parentRef ? lookup.get(parentRef) : null;
        if (
            parent &&
            parent.sessionId !== session.sessionId &&
            !relationshipCreatesCycle(session, parent, lookup)
        ) {
            const children = childrenByParentId.get(parent.sessionId) ?? [];
            children.push(session);
            childrenByParentId.set(parent.sessionId, children);
            continue;
        }

        roots.push({
            session,
            isDetachedAgent: Boolean(parentRef),
        });
    }

    const groups: AiSessionHierarchyGroup[] = [];
    const rootSessionIds: string[] = [];

    for (const { session: root, isDetachedAgent } of roots) {
        rootSessionIds.push(root.sessionId);
        const ancestry = new Map<string, { parent: AIChatSession; depth: number }>();
        const children: AIChatSession[] = [];
        const rootMatches = sessionMatchesFilter(root, normalizedFilter);
        const matches = new Set<string>();
        const pending = [root];
        while (pending.length) {
            const parent = pending.pop()!;
            if (parent !== root) {
                children.push(parent);
                if (!rootMatches && sessionMatchesFilter(parent, normalizedFilter)) {
                    matches.add(parent.sessionId);
                }
            }
            const depth = (ancestry.get(parent.sessionId)?.depth ?? 0) + 1;
            const siblings = childrenByParentId.get(parent.sessionId) ?? [];
            for (const child of siblings.sort(compareSiblings).reverse()) {
                ancestry.set(child.sessionId, { parent, depth });
                pending.push(child);
            }
        }
        if (!rootMatches && matches.size === 0) continue;

        // Keep the path to a matching grandchild visible when filtering.
        if (!rootMatches) {
            for (let i = children.length - 1; i >= 0; i--) {
                const id = children[i].sessionId;
                if (matches.has(id)) matches.add(ancestry.get(id)!.parent.sessionId);
            }
        }
        const visibleChildren = rootMatches
            ? children
            : children.filter((child) => matches.has(child.sessionId));
        const sessionIds = [
            root.sessionId,
            ...children.map((child) => child.sessionId),
        ];
        const latestUpdatedAt = [root, ...children].reduce(
            (latest, candidate) =>
                Math.max(latest, getSessionUpdatedAt(candidate)),
            0,
        );

        groups.push({
            root,
            children,
            visibleChildren,
            ancestry,
            isDetachedAgent,
            isPinnedRoot: pinnedSessionIds.has(root.sessionId),
            hasOpenSession: sessionIds.some((sessionId) =>
                openSessionIds.has(sessionId),
            ),
            latestUpdatedAt,
            sessionIds,
        });
    }

    return { groups, rootSessionIds };
}

function createSiblingComparator(
    compareSiblings: AiSessionHierarchySiblingComparator | null | undefined,
    indexBySessionId: ReadonlyMap<string, number>,
): AiSessionHierarchySiblingComparator {
    return (left, right) => {
        const customComparison = compareSiblings?.(left, right) ?? 0;
        if (customComparison !== 0) {
            return customComparison;
        }

        if (!compareSiblings) {
            return compareSessionsByUpdatedAtDesc(left, right);
        }

        return (
            (indexBySessionId.get(left.sessionId) ?? Number.MAX_SAFE_INTEGER) -
            (indexBySessionId.get(right.sessionId) ?? Number.MAX_SAFE_INTEGER)
        );
    };
}
