import { ApiClient, ApiSessionClient } from '@/lib';
import { MessageQueue2 } from '@/utils/MessageQueue2';
import { AgentSessionBase } from '@/agent/sessionBase';
import type { AgyMode, PermissionMode } from './types';
import type { LocalLaunchExitReason } from '@/agent/localLaunchPolicy';
import type { SessionEffort, SessionModel } from '@/api/types';
import type { RoomNativeTaskProcessBinding } from '@hapi/protocol/roomAgentPolicy';

type LocalLaunchFailure = {
    message: string;
    exitReason: LocalLaunchExitReason;
};

/**
 * Antigravity (agy) session. Driven via persistent ACP (`agy acp --stdio`) in
 * remote mode; retains headless compatibility helpers for existing tests.
 */
export class AgySession extends AgentSessionBase<AgyMode> {
    readonly startedBy: 'runner' | 'terminal';
    readonly nativeRoomBinding: RoomNativeTaskProcessBinding | null;
    readonly onRoomStartupConfirmed?: (acpSessionId: string, storeFingerprint: string) => Promise<void>;
    localLaunchFailure: LocalLaunchFailure | null = null;
    /** Set by the driver; lets the CLI cancel a batch held in retry backoff. */
    cancelRetryDelivery: ((localId: string) => boolean) | null = null;
    onRuntimeConfigChange: ((config: {
        permissionMode?: PermissionMode;
        model?: SessionModel;
        effort?: SessionEffort;
    }) => void) | null = null;

    constructor(opts: {
        api: ApiClient;
        client: ApiSessionClient;
        path: string;
        logPath: string;
        sessionId: string | null;
        messageQueue: MessageQueue2<AgyMode>;
        onModeChange: (mode: 'local' | 'remote') => void;
        mode?: 'local' | 'remote';
        startedBy: 'runner' | 'terminal';
        permissionMode?: PermissionMode;
        model?: SessionModel;
        effort?: SessionEffort;
        nativeRoomBinding?: RoomNativeTaskProcessBinding | null;
        onRoomStartupConfirmed?: (acpSessionId: string, storeFingerprint: string) => Promise<void>;
    }) {
        super({
            api: opts.api,
            client: opts.client,
            path: opts.path,
            logPath: opts.logPath,
            sessionId: opts.sessionId,
            messageQueue: opts.messageQueue,
            onModeChange: opts.onModeChange,
            mode: opts.mode,
            sessionLabel: 'AgySession',
            sessionIdLabel: 'Antigravity',
            applySessionIdToMetadata: (metadata, sessionId, extras) => ({
                ...metadata,
                agySessionId: sessionId,
                ...extras
            }),
            permissionMode: opts.permissionMode,
            model: opts.model,
            effort: opts.effort,
            acknowledgeMessagesOnDequeue: false
        });

        this.startedBy = opts.startedBy;
        this.nativeRoomBinding = opts.nativeRoomBinding ?? null;
        this.onRoomStartupConfirmed = opts.onRoomStartupConfirmed;
        this.permissionMode = opts.permissionMode;
        this.model = opts.model;
        this.effort = opts.effort;
    }

    getPermissionMode = (): PermissionMode | undefined => {
        return this.permissionMode === 'always-proceed' || this.permissionMode === 'request-review'
            ? this.permissionMode
            : undefined;
    };

    getModel = (): SessionModel | undefined => {
        return this.model;
    };

    getEffort = (): SessionEffort | undefined => {
        return this.effort;
    };

    setPermissionMode = (mode: PermissionMode): void => {
        this.permissionMode = mode;
        this.onRuntimeConfigChange?.({
            permissionMode: this.getPermissionMode(),
            model: this.model,
            effort: this.effort,
        });
    };

    setModel = (model: SessionModel): void => {
        this.model = model;
        this.onRuntimeConfigChange?.({
            permissionMode: this.getPermissionMode(),
            model: this.model,
            effort: this.effort,
        });
    };

    setEffort = (effort: SessionEffort): void => {
        this.effort = effort;
        this.onRuntimeConfigChange?.({
            permissionMode: this.getPermissionMode(),
            model: this.model,
            effort: this.effort,
        });
    };

    recordLocalLaunchFailure = (message: string, exitReason: LocalLaunchExitReason): void => {
        this.localLaunchFailure = { message, exitReason };
    };

    sendAgentMessage = (message: unknown): void => {
        this.client.sendAgentMessage(message);
    };

    sendUserMessage = (text: string): void => {
        this.client.sendUserMessage(text);
    };

    sendSessionEvent = (event: Parameters<ApiSessionClient['sendSessionEvent']>[0]): void => {
        this.client.sendSessionEvent(event);
    };
}
