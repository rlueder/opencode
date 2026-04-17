import { spawn, type ChildProcess } from "child_process"
import { createRequire } from "module"
import path from "path"
import fs from "fs/promises"
import {
  ClientSideConnection,
  ndJsonStream,
  type Agent,
  type Client,
  type InitializeRequest,
  type ModelInfo,
  type NewSessionResponse,
  type RequestPermissionRequest,
  type RequestPermissionResponse,
  type SessionNotification,
} from "@agentclientprotocol/sdk"
import { Log } from "@/util"
import { Global } from "@/global"

const log = Log.create({ service: "claude-acp" })

const PROTOCOL_VERSION = 1

export type NotificationListener = (n: SessionNotification) => void
export type PermissionListener = (
  req: RequestPermissionRequest,
) => Promise<RequestPermissionResponse> | RequestPermissionResponse

export interface AcpSubprocess {
  readonly agent: Agent
  readonly initialized: Promise<void>
  getOrCreateSession(opencodeSessionId: string, cwd: string): Promise<string>
  getDiscoveredModels(): ModelInfo[]
  subscribe(sessionId: string, onNotification: NotificationListener, onPermission: PermissionListener): () => void
  dispose(): Promise<void>
}

export type AuthMethodMeta = {
  "terminal-auth"?: { command: string; args: string[]; label?: string }
} & Record<string, unknown>

export interface AuthMethod {
  id: string
  name: string
  description?: string | null
  type?: string | null
  args?: string[]
  _meta?: AuthMethodMeta | null
}

type NewSessionWithModels = NewSessionResponse & {
  models?: { availableModels?: ModelInfo[] } | null
}

const MODEL_CACHE_FILE = path.join(Global.Path.cache, "claude-acp-models.json")

export async function readModelCache(): Promise<ModelInfo[]> {
  const parsed = await fs
    .readFile(MODEL_CACHE_FILE, "utf8")
    .then((raw) => JSON.parse(raw))
    .catch(() => null)
  return Array.isArray(parsed) ? (parsed as ModelInfo[]) : []
}

async function writeModelCache(models: ModelInfo[]): Promise<void> {
  await fs
    .mkdir(path.dirname(MODEL_CACHE_FILE), { recursive: true })
    .then(() => fs.writeFile(MODEL_CACHE_FILE, JSON.stringify(models, null, 2)))
    .catch((err) => log.info("model cache write failed", { err: String(err) }))
}

function resolveEntrypoint(): string {
  const require = createRequire(import.meta.url)
  return require.resolve("@agentclientprotocol/claude-agent-acp/dist/index.js")
}

function bindStdioStream(child: ChildProcess) {
  const writable = new WritableStream<Uint8Array>({
    write(chunk) {
      return new Promise<void>((resolve, reject) => {
        child.stdin!.write(chunk, (err) => (err ? reject(err) : resolve()))
      })
    },
  })
  const readable = new ReadableStream<Uint8Array>({
    start(controller) {
      child.stdout!.on("data", (chunk: Buffer) => controller.enqueue(new Uint8Array(chunk)))
      child.stdout!.on("end", () => controller.close())
      child.stdout!.on("error", (err) => controller.error(err))
    },
  })
  return ndJsonStream(writable, readable)
}

const INIT_REQUEST: InitializeRequest = {
  protocolVersion: PROTOCOL_VERSION,
  clientCapabilities: {
    fs: { readTextFile: false, writeTextFile: false },
    terminal: false,
  },
}

let shared: Promise<AcpSubprocess> | null = null

export function getSharedClaudeAcp(): Promise<AcpSubprocess> {
  if (shared) return shared
  shared = spawnClaudeAcp().catch((err) => {
    shared = null
    throw err
  })
  return shared
}

async function spawnClaudeAcp(): Promise<AcpSubprocess> {
  const entrypoint = resolveEntrypoint()
  log.info("spawning", { entrypoint })
  const child = spawn(process.execPath, [entrypoint], {
    stdio: ["pipe", "pipe", "pipe"],
    env: process.env,
  })

  child.on("exit", (code, signal) => {
    log.info("exited", { code, signal })
    shared = null
  })
  child.on("error", (err) => log.error("process error", { err }))

  child.stderr?.on("data", (buf: Buffer) => {
    const line = buf.toString("utf8").trimEnd()
    if (line) log.info("stderr", { line })
  })

  const notificationListeners = new Map<string, NotificationListener>()
  const permissionListeners = new Map<string, PermissionListener>()
  const sessionMap = new Map<string, Promise<string>>()
  const state = { discoveredModels: [] as ModelInfo[] }

  const client: Client = {
    async sessionUpdate(params) {
      notificationListeners.get(params.sessionId)?.(params)
    },
    async requestPermission(params) {
      const listener = permissionListeners.get(params.sessionId)
      return listener ? listener(params) : { outcome: { outcome: "cancelled" } }
    },
  }

  const agent = new ClientSideConnection(() => client, bindStdioStream(child)) as unknown as Agent
  const initialized = agent.initialize(INIT_REQUEST).then(() => undefined)

  async function getOrCreateSession(opencodeSessionId: string, cwd: string): Promise<string> {
    await initialized
    const existing = sessionMap.get(opencodeSessionId)
    if (existing) return existing
    const pending = agent.newSession({ cwd, mcpServers: [] }).then((res) => {
      const models = (res as NewSessionWithModels).models?.availableModels
      if (models && models.length > 0) {
        state.discoveredModels = models
        void writeModelCache(models)
      }
      return res.sessionId
    })
    sessionMap.set(opencodeSessionId, pending)
    return pending.catch((err) => {
      sessionMap.delete(opencodeSessionId)
      throw err
    })
  }

  return {
    agent,
    initialized,
    getOrCreateSession,
    getDiscoveredModels: () => state.discoveredModels,
    subscribe(sessionId, onNotification, onPermission) {
      notificationListeners.set(sessionId, onNotification)
      permissionListeners.set(sessionId, onPermission)
      return () => {
        notificationListeners.delete(sessionId)
        permissionListeners.delete(sessionId)
      }
    },
    dispose: async () => {
      shared = null
      if (child.exitCode !== null || child.signalCode !== null) return
      child.kill()
      await Promise.race([
        new Promise<void>((resolve) => child.once("exit", () => resolve())),
        new Promise<void>((resolve) =>
          setTimeout(() => {
            if (child.exitCode === null && child.signalCode === null) child.kill("SIGKILL")
            resolve()
          }, 2000),
        ),
      ])
    },
  }
}

type AgentWithSetSessionModel = Agent & {
  unstable_setSessionModel?: (params: { sessionId: string; modelId: string }) => Promise<unknown>
}

export async function setSessionModel(agent: Agent, sessionId: string, modelId: string): Promise<void> {
  const typed = agent as AgentWithSetSessionModel
  if (!typed.unstable_setSessionModel) return
  await typed.unstable_setSessionModel({ sessionId, modelId })
}

/**
 * Spawn a transient subprocess, call `initialize`, read the advertised
 * auth methods, then shut the subprocess down. Used by the auth login
 * command to discover the author-blessed OAuth flow.
 */
export async function probeAuthMethods(): Promise<{ methods: AuthMethod[]; entrypoint: string }> {
  const entrypoint = resolveEntrypoint()
  const child = spawn(process.execPath, [entrypoint], {
    stdio: ["pipe", "pipe", "pipe"],
    env: process.env,
  })
  child.stderr?.on("data", () => {})

  const probeClient: Client = {
    async sessionUpdate() {},
    async requestPermission() {
      return { outcome: { outcome: "cancelled" } }
    },
  }

  const agent = new ClientSideConnection(() => probeClient, bindStdioStream(child)) as unknown as Agent

  const resp = await agent
    .initialize({
      protocolVersion: PROTOCOL_VERSION,
      clientCapabilities: {
        fs: { readTextFile: false, writeTextFile: false },
        terminal: true,
        _meta: { "terminal-auth": true },
      },
    })
    .finally(() => child.kill())

  const methods = ((resp as unknown as { authMethods?: AuthMethod[] }).authMethods ?? []) as AuthMethod[]
  return { methods, entrypoint }
}
