/**
 * pi-agents — Direct V2 subagent control tools plus pi-dev custom agents,
 * worktrees, transcripts, group notifications, and the interactive FleetView.
 */

import { randomUUID } from "node:crypto";
import type { ExtensionAPI, ExtensionContext } from "@earendil-works/pi-coding-agent";
import type { PiDevConfig } from "../../shared/infra/config.ts";
import { activeRoutingPreset } from "../routing/adapters/routing.ts";
import { onSubagentApprovalRequest } from "./approval/events.ts";
import { registerAgents, setDefaultsDisabled } from "./config/agent-types.ts";
import { loadCustomAgents } from "./config/custom-agents.ts";
import { applyAgentModelOverrides } from "./config/model-overrides.ts";
import { applyAndEmitLoaded, applySettings, loadSettings } from "./config/settings.ts";
import { AgentManager } from "./lifecycle/agent-manager.ts";
import { getAgentSessionId } from "./lifecycle/agent-tree.ts";
import { spawnNamed } from "./lifecycle/task-paths.ts";
import { createAgentCompletionHandler } from "./messaging/agent-completion.ts";
import { createSubagentApprovalHandler } from "./messaging/approval-broker.ts";
import { registerNotificationRenderer } from "./messaging/notifications.ts";
import { registerSubagentMessageRenderer } from "./messaging/subagent-message-renderer.ts";
import {
    bindSubagentMessenger,
    createSubagentMessenger,
    type SubagentMessageDetails,
} from "./messaging/subagent-messages.ts";
import type { AgentRecord, JoinMode } from "./state/types.ts";
import { registerAgentsCommand } from "./tools/agents-command.ts";
import { SubagentController } from "./tools/operations.ts";
import { spawnExecutionAgent } from "./tools/spawn.ts";
import { createV2Tools } from "./tools/v2-tools.ts";
import type { AgentActivity } from "./ui/agent-format.ts";
import { FleetList } from "./ui/fleet-list.ts";

export default function registerSubagents(
    pi: ExtensionAPI,
    configRef: { current: PiDevConfig } = { current: {} },
) {
    registerNotificationRenderer(pi);
    registerSubagentMessageRenderer(pi);

    const reloadCustomAgents = () => {
        const userAgents = loadCustomAgents(process.cwd());
        registerAgents(userAgents);
        applyAgentModelOverrides(configRef.current, activeRoutingPreset(pi));
    };
    reloadCustomAgents();

    const agentActivity = new Map<string, AgentActivity>();
    const parentMessenger = createSubagentMessenger(pi);
    const deliveries = new Map<
        string,
        { pi: ExtensionAPI; messenger: ReturnType<typeof createSubagentMessenger> }
    >();
    const childControllers = new Map<string, SubagentController>();
    const retiredConversations = new WeakSet<AgentRecord>();
    const unloadedMail = new WeakMap<AgentRecord, SubagentMessageDetails[]>();
    const startParentMessenger = bindSubagentMessenger(pi, parentMessenger, (id) => {
        deliveries.clear();
        deliveries.set(id, { pi, messenger: parentMessenger });
    });

    let manager: AgentManager;
    let fleet: FleetList;
    let operations: SubagentController;
    let currentCtx: ExtensionContext | undefined;

    const queueMail = (sessionId: string, details: SubagentMessageDetails): boolean => {
        const target = manager
            .listAgents()
            .find((record) => getAgentSessionId(record) === sessionId);
        if (target && (manager.isClosing(target.id) || retiredConversations.has(target)))
            return false;
        if (target && (!target.session || manager.isRuntimeDisposing(target.id))) {
            const pending = unloadedMail.get(target) ?? [];
            pending.push(details);
            unloadedMail.set(target, pending);
            fleet.setPendingMail?.(target.id, pending.length);
            return true;
        }
        return (
            deliveries
                .get(sessionId)
                ?.messenger.queueOnly(
                    sessionId,
                    details.sender,
                    details.message,
                    details.task,
                    details.completion,
                ) ?? false
        );
    };

    const completion = createAgentCompletionHandler({
        pi,
        getRecord: (id) => manager.getRecord(id),
        onAgentFinishedUI: (id) => {
            agentActivity.delete(id);
            fleet.onAgentFinished(id);
        },
    });

    manager = new AgentManager(
        completion.onAgentComplete,
        undefined,
        (record) => {
            pi.events.emit("subagents:started", {
                id: record.id,
                generation: record.generation,
                type: record.type,
                description: record.description,
            });
        },
        (record, info) => {
            pi.events.emit("subagents:compacted", {
                id: record.id,
                type: record.type,
                description: record.description,
                reason: info.reason,
                tokensBefore: info.tokensBefore,
                compactionCount: record.compactionCount,
            });
        },
        (record) => {
            childControllers.get(record.id)?.invalidate();
            const id = getAgentSessionId(record);
            if (id) {
                deliveries.get(id)?.messenger.dispose();
                deliveries.delete(id);
            }
        },
        (record) =>
            (childPi, getChildTools = () => childPi.getActiveTools()) => {
                const child = operations.forChild(childPi, record, getChildTools);
                childControllers.set(record.id, child);
                const messenger = createSubagentMessenger(childPi, (pending) =>
                    fleet.setPendingMail?.(record.id, pending),
                );
                let sessionId: string | undefined;
                const start = bindSubagentMessenger(childPi, messenger, (id) => {
                    sessionId = id;
                    deliveries.set(id, { pi: childPi, messenger });
                });
                childPi.on("session_start", (_event, ctx) => start(ctx));
                const retireDescendants = async () => {
                    if (!sessionId) return;
                    const descendants = manager
                        .listAgents()
                        .filter(
                            (candidate) =>
                                candidate.id !== record.id &&
                                manager.tree.containsSession(record.id, candidate.parentSessionId),
                        );
                    for (const descendant of descendants) retiredConversations.add(descendant);
                    await Promise.allSettled(
                        descendants.map((descendant) => manager.close(descendant.id)),
                    );
                };
                childPi.on("session_shutdown", async () => {
                    child.invalidate();
                    messenger.dispose();
                    if (sessionId && deliveries.get(sessionId)?.messenger === messenger)
                        deliveries.delete(sessionId);
                    if (childControllers.get(record.id) === child)
                        childControllers.delete(record.id);
                    if (
                        !manager.isRuntimeDisposing(record.id) &&
                        !manager.isRuntimeReopening(record.id)
                    )
                        await retireDescendants();
                });
                childPi.on("session_before_switch", () => child.invalidate());
                childPi.on("session_tree", async (_event, ctx) => {
                    child.invalidate();
                    messenger.dispose();
                    start(ctx);
                    await retireDescendants();
                });
                return child;
            },
    );

    manager.taskDelivery = {
        getMessenger: (id) => deliveries.get(id)?.messenger,
        queueMail,
    };
    manager.onRuntimeLoaded = (record) => {
        const id = getAgentSessionId(record);
        const messenger = id && deliveries.get(id)?.messenger;
        if (!messenger) return;
        const pending = unloadedMail.get(record);
        while (pending?.length) {
            const mail = pending[0];
            if (!mail) break;
            if (!messenger.queueOnly(id, mail.sender, mail.message, mail.task, mail.completion))
                break;
            pending.shift();
        }
        if (!pending?.length) unloadedMail.delete(record);
    };
    manager.runtimes.hasPendingMail = (record) => {
        const id = getAgentSessionId(record);
        return (
            !!unloadedMail.get(record)?.length ||
            (!!id && (deliveries.get(id)?.messenger.observe().pending ?? 0) > 0)
        );
    };

    const getSpawnDeps = () => ({
        pi,
        manager,
        agentActivity,
        fleet,
        reloadCustomAgents,
        isScopeModelsEnabled,
        getDefaultJoinMode,
        trackSpawned: completion.trackSpawned,
    });

    // Programmatic manager registry, matching the direct-tool API.
    const MANAGER_KEY = Symbol.for("pi-subagents:manager");
    const spawnInternal = (
        piRef: ExtensionAPI,
        ctx: ExtensionContext,
        type: string,
        prompt: string,
        options: Parameters<AgentManager["spawn"]>[4],
    ) => {
        const allowedTools = (piRef.getActiveTools?.() ?? []).filter(
            (name) => !options.allowedTools || options.allowedTools.includes(name),
        );
        const snapshot = operations.captureContext(ctx, options.forkContext, allowedTools);
        const signal = AbortSignal.any([
            approvalOwner.signal,
            ...(snapshot.signal ? [snapshot.signal] : []),
        ]);
        return spawnNamed(
            manager,
            piRef,
            snapshot,
            type,
            prompt,
            {
                ...options,
                taskName: options.taskName ?? `task_${randomUUID().replaceAll("-", "")}`,
                allowedTools,
            },
            signal,
        );
    };
    Reflect.set(globalThis, MANAGER_KEY, {
        waitForAll: () => manager.waitForAll(),
        hasRunning: () => manager.hasRunning(),
        spawn: spawnInternal,
        getRecord: (id: string) => manager.getRecord(id),
        close: (id: string) => manager.close(id),
        disposeRuntime: (id: string) => manager.disposeRuntime(id),
    });

    let approvalOwner = new AbortController();

    pi.on("session_start", async (_event, ctx) => {
        operations.invalidate();
        approvalOwner.abort();
        approvalOwner = new AbortController();
        currentCtx = ctx;
        reloadCustomAgents();
        const settings = loadSettings(ctx.cwd);
        applySettings(settings, settingsAppliers);
        pi.events.emit("subagents:settings_loaded", { settings });
        startParentMessenger(ctx);
    });

    pi.on("session_before_switch", async () => {
        operations.invalidate();
        parentMessenger.dispose();
        deliveries.clear();
        approvalOwner.abort();
        currentCtx = undefined;
        for (const record of manager.listAgents()) retiredConversations.add(record);
        await Promise.allSettled(manager.listAgents().map((record) => manager.close(record.id)));
    });

    pi.events.emit("subagents:ready", {});

    fleet = new FleetList(manager, agentActivity);
    pi.events.on("pidev:todo_widget_updated", () => fleet.placeAfterTodo());

    const unsubBashGateApproval = onSubagentApprovalRequest(
        pi,
        createSubagentApprovalHandler({
            getContext: () => currentCtx,
            manager,
            fleet,
            agentActivity,
        }),
    );

    let fleetViewEnabled = true;
    function setFleetViewEnabled(enabled: boolean): void {
        fleetViewEnabled = enabled;
        fleet.setEnabled(enabled);
    }

    let defaultJoinMode: JoinMode = "smart";
    function getDefaultJoinMode(): JoinMode {
        return defaultJoinMode;
    }
    function setDefaultJoinMode(mode: JoinMode): void {
        defaultJoinMode = mode;
    }

    let scopeModelsEnabled = false;
    function isScopeModelsEnabled(): boolean {
        return scopeModelsEnabled;
    }
    function setScopeModelsEnabled(enabled: boolean): void {
        scopeModelsEnabled = enabled;
    }

    function setDisableDefaultAgents(enabled: boolean): void {
        setDefaultsDisabled(enabled);
        reloadCustomAgents();
    }

    let modelDefaults: { defaultModel?: string; defaultReasoningEffort?: string } = {};
    const settingsAppliers = {
        setModelDefaults: (defaults: {
            defaultModel?: string | undefined;
            defaultReasoningEffort?: string | undefined;
        }) => {
            modelDefaults = {
                ...(defaults.defaultModel !== undefined
                    ? { defaultModel: defaults.defaultModel }
                    : {}),
                ...(defaults.defaultReasoningEffort !== undefined
                    ? { defaultReasoningEffort: defaults.defaultReasoningEffort }
                    : {}),
            };
        },
        setMaxConcurrent: (n: number) => manager.setMaxConcurrent(n),
        setMaxDepth: (n: number) => manager.setMaxDepth(n),
        setDefaultJoinMode,
        setScopeModels: setScopeModelsEnabled,
        setDisableDefaultAgents,
        setFleetView: setFleetViewEnabled,
    };

    pi.on("tool_execution_start", async (_event, ctx) => {
        fleet.setUICtx(ctx.ui);
    });

    applyAndEmitLoaded(settingsAppliers, (event, payload) => pi.events.emit(event, payload));

    operations = new SubagentController(
        pi,
        createV2Tools(pi, {
            manager,
            fleet,
            getModelDefaults: () => modelDefaults,
            ...manager.taskDelivery,
            spawn: (ctx, type, prompt, options, signal) =>
                spawnExecutionAgent(getSpawnDeps(), ctx, type, prompt, options, signal),
        }),
        manager,
        () => pi.getActiveTools?.() ?? [],
    );
    operations.registerTools();

    pi.on("session_tree", async (_event, ctx) => {
        operations.invalidate();
        approvalOwner.abort();
        approvalOwner = new AbortController();
        currentCtx = ctx;
        parentMessenger.dispose();
        startParentMessenger(ctx);
        for (const record of manager.listAgents()) retiredConversations.add(record);
        await Promise.allSettled(manager.listAgents().map((record) => manager.close(record.id)));
    });

    registerAgentsCommand(pi, {
        manager,
        agentActivity,
        reloadCustomAgents,
        getDefaultJoinMode,
        setDefaultJoinMode,
        isScopeModelsEnabled,
        setScopeModelsEnabled,
        setDisableDefaultAgents,
        isFleetViewEnabled: () => fleetViewEnabled,
        setFleetViewEnabled: setFleetViewEnabled,
    });

    pi.on("session_shutdown", async () => {
        operations.invalidate();
        approvalOwner.abort();
        currentCtx = undefined;
        unsubBashGateApproval();
        Reflect.deleteProperty(globalThis, MANAGER_KEY);
        manager.abortAll();
        parentMessenger.dispose();
        completion.dispose();
        fleet.dispose();
        await manager.shutdown();
    });
}
