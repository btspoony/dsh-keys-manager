/**
 * Projection between the DSH llm seam and the omp transports.
 *
 * Every route shares one engine: the request builders differ only in the
 * transport identity and which request knobs the wire carries; the event
 * projection differs only in a {@link RouteProfile}. The route-specific pieces
 * are data, not a second implementation:
 *
 * - Each `project<Route>Request` turns one assembled `GenerateOptions` into the
 *   transport's three arguments (model, context, options): the one-shot
 *   `system` argument and a leading run of system messages move to the route's
 *   system slot, history keeps text, reasoning, tool calls and tool results,
 *   the active tool declarations become MCP tool definitions, and a selected
 *   reasoning effort is routed or refused per the route.
 * - {@link projectEvents} turns the transport's `AssistantMessageEvent` stream
 *   into `StreamChunk`s. Block indexes stay omp's `contentIndex`, as the
 *   reference pi-ai adapter does, and failures arrive as a terminal `finish`
 *   (usage first) rather than as throws, matching omp's in-band error style.
 *
 * Tool execution stays on DSH's side: an unhandled tool call reaches DSH's
 * loop, and the next request replays the result from `toolHistory`/`tool`
 * messages. The adapter never executes a tool itself.
 *
 * Scope: text, reasoning, tool calls and tool results are carried. Images and
 * files are refused with a typed `LlmError` instead of being dropped, so an
 * unsupported turn fails loudly and names the limit. The same rule covers
 * genuinely unsupported content: a reasoning effort the model does not
 * advertise and a system message that is not part of the leading prompt are
 * refused by name rather than silently dropped or reordered.
 *
 * Request knobs are not content: each route forwards only the knobs its wire
 * carries and ignores the rest, so they never fail the call. DSH sets
 * `purpose` on every compaction (`dsh-compaction-basic`) and session-title
 * (`dsh-session-title-llm`) request and forwards a configured `maxTokens` with
 * the compaction one, so refusing either would buy nothing the wire can carry.
 *
 * `toolHistory` is consumed but cannot be replayed: the transport advertises one
 * declaration set per request (MCP definitions) and its history carries no
 * declaration updates. DSH's own `projectToolUpdates` already folds history
 * into `options.tools` for a route that declares no update mode, so the active
 * set is the projection and `toolHistory` only has to be accepted rather than
 * refused — without that, a session that ever changed tools could not use this
 * route at all.
 *
 * Public surface: {@link RouteProfile} is the route-record type, and each
 * route record ({@link DEVIN_PROFILE}, …) is exported beside its projection
 * function, together with that function's return contract
 * ({@link ProjectedDevinRequest}, …). The adapter takes a route record instead
 * of branching on the provider id, so the records are this package's
 * route-record convention, not incidental exports.
 *
 * @module dsh-llm-omp-transports/projection
 */
import {
  CONTEXT_WINDOW_EXCEEDED_CODE,
  EMPTY_RESPONSE_CODE,
  LlmError,
  ToolCallId,
  attributionHeaders,
  isContextWindowExceededError,
} from '@deepseek-ai/dsh-llm'
import type {
  AssistantMessage as DshAssistantMessage,
  ContentBlock,
  GenerateOptions,
  LlmFailure,
  StreamChunk,
  TokenUsage,
  ToolCallBlock,
  ToolResultMessage,
} from '@deepseek-ai/dsh-llm'

import { attributionPreservingFetch } from './transport/fetch.js'
import type {
  DevinModelRow,
  FactoryDroidModelRow,
  GitLabDuoAgentModelRow,
  GitLabDuoModelRow,
  GoogleModelRow,
  OmpAssistantMessage,
  OmpAssistantMessageEvent,
  OmpContentBlock,
  OmpContext,
  OmpDevinModel,
  OmpDevinOptions,
  OmpFactoryDroidModel,
  OmpAntigravityCliModel,
  OmpAntigravityCliOptions,
  OmpFactoryDroidOptions,
  OmpGitLabDuoAgentModel,
  OmpGitLabDuoModel,
  OmpGitLabDuoOptions,
  OmpGitLabDuoWorkflowOptions,
  OmpHistoryMessage,
  OmpTool,
  OmpToolCallBlock,
  OmpUsage,
} from './omp.js'

/** Machine code for content kinds (images, files) the adapter cannot send. */
export const CONTENT_UNSUPPORTED = 'CONTENT_UNSUPPORTED'
/** Machine code for a historical tool call whose arguments are not a JSON object. */
export const TOOL_ARGUMENTS_INVALID = 'TOOL_ARGUMENTS_INVALID'
/** Machine code for a tool-call event that does not carry its call block. */
export const MALFORMED_TOOL_CALL = 'MALFORMED_TOOL_CALL'
/** Machine code for an event kind this adapter does not recognize. */
export const UNKNOWN_EVENT = 'UNKNOWN_EVENT'
/** Machine code for a terminal stop reason the adapter does not recognize. */
export const UNKNOWN_FINISH = 'UNKNOWN_FINISH'
/** Machine code for a transport stream that ended without a terminal event. */
export const STREAM_CLOSED = 'STREAM_CLOSED'
/** Machine code for a reasoning effort the selected model does not advertise. */
export const UNSUPPORTED_REASONING_EFFORT = 'UNSUPPORTED_REASONING_EFFORT'
/** Machine code for a turn the caller's own signal cancelled. */
const ABORTED_CODE = 'ABORTED'

/** A terminal stream chunk; the only chunk that ends one turn. */
type FinishChunk = Extract<StreamChunk, { type: 'finish' }>

/**
 * The route-specific facts of the shared projection.
 *
 * The transport identity, and the provider-neutral code a transport failure
 * falls back to.
 */
export interface RouteProfile {
  /** Provider route id: history identity and the label inside error messages. */
  readonly provider:
    | 'devin'
    | 'factory-droid'
    | 'gitlab-duo'
    | 'gitlab-duo-agent'
    | 'antigravity-cli'
  /** omp's `Api` for the route. */
  readonly api:
    | 'devin-agent'
    | 'factory-droid-agent'
    | 'gitlab-duo-agent'
    | 'gitlab-duo'
    | 'antigravity-acp'
  /** Provider-neutral code an unclassified transport failure maps to. */
  readonly fallbackErrorCode: string
}

/**
 * The Devin route's projection facts.
 */
export const DEVIN_PROFILE = {
  provider: 'devin',
  api: 'devin-agent',
  fallbackErrorCode: 'PROVIDER_ERROR',
} as const satisfies RouteProfile

/**
 * The Factory Droid route's projection facts.
 *
 * The transport emits plain tool calls and finishes the turn `toolUse`, so
 * DSH's own tool loop is the native mode (`externalToolExecutor` is never sent
 * — `FactoryDroidOptions` has no such field).
 */
export const FACTORY_DROID_PROFILE = {
  provider: 'factory-droid',
  api: 'factory-droid-agent',
  fallbackErrorCode: 'PROVIDER_ERROR',
} as const satisfies RouteProfile

/**
 * The GitLab Duo proxy route's projection facts.
 *
 * The proxy delegates to the three generic transports, whose tool calls are
 * plain and finish `toolUse` — DSH's own loop executes them.
 */
export const GITLAB_DUO_PROFILE = {
  provider: 'gitlab-duo',
  api: 'gitlab-duo',
  fallbackErrorCode: 'PROVIDER_ERROR',
} as const satisfies RouteProfile

/**
 * The GitLab Duo agent route's projection facts.
 *
 * The server-side workflow loop yields at every tool call with the same plain
 * event shape, so the call is DSH's to execute. No wire model id either — the
 * transport drives the workflow, and the row's id is its `selectedModelIdentifier`.
 */
export const GITLAB_DUO_AGENT_PROFILE = {
  provider: 'gitlab-duo-agent',
  api: 'gitlab-duo-agent',
  fallbackErrorCode: 'PROVIDER_ERROR',
} as const satisfies RouteProfile

/** The Antigravity CLI (ACP) route's projection facts: the CLI owns the transport. */
export const ANTIGRAVITY_CLI_PROFILE = {
  provider: 'antigravity-cli',
  api: 'antigravity-acp',
  fallbackErrorCode: 'PROVIDER_ERROR',
} as const satisfies RouteProfile

/** Token counters of a historical assistant message; the transport never re-prices history. */
const EMPTY_USAGE: OmpUsage = Object.freeze({
  input: 0,
  output: 0,
  cacheRead: 0,
  cacheWrite: 0,
  totalTokens: 0,
})

/** The Devin request projection's three positional transport arguments. */
export interface ProjectedDevinRequest {
  readonly model: OmpDevinModel
  readonly context: OmpContext
  /**
   * Transport options without the credential. The adapter resolves the token
   * only for a request the projection accepted, then injects `apiKey`.
   */
  readonly options: Omit<OmpDevinOptions, 'apiKey'> & { readonly apiKey?: string }
}

/**
 * Project one DSH request onto the omp Devin transport's arguments.
 *
 * Devin is a chat stream, not an agent protocol: it has no external-executor
 * handoff, so that option is never sent and DSH's tool loop is the native mode.
 * The wire carries the request knobs (`maxTokens`, `temperature`,
 * `stopSequences`), so those are forwarded instead of ignored.
 * No `wireModelId`: the pinned catalog has no `thinking` rows, so any requested
 * effort is refused rather than routed.
 *
 * @param row - catalog row for the requested model.
 * @param options - the assembled DSH request.
 * @param accessToken - bearer token already resolved for this call; omit it to
 *   project before the credential is read.
 * @returns the transport arguments, ready to hand to `streamDevin`.
 * @throws LlmError with {@link CONTENT_UNSUPPORTED} for content kinds this route
 *   cannot send, and for a system message that is not part of the leading prompt.
 * @throws LlmError with {@link TOOL_ARGUMENTS_INVALID} for a historical tool call
 *   whose arguments are not a JSON object.
 * @throws LlmError with {@link UNSUPPORTED_REASONING_EFFORT} for any selected
 *   effort: no pinned Devin row advertises one.
 */
export function projectDevinRequest(
  row: DevinModelRow,
  options: GenerateOptions<string>,
  accessToken?: string,
): ProjectedDevinRequest {
  if (options.reasoningEffort !== undefined) {
    throw new LlmError(
      `llm-omp-transports: devin model "${row.id}" does not advertise reasoning effort "${options.reasoningEffort}"`,
      UNSUPPORTED_REASONING_EFFORT,
    )
  }
  const context = projectContext(DEVIN_PROFILE, options)
  return {
    model: { api: DEVIN_PROFILE.api, provider: DEVIN_PROFILE.provider, ...row },
    context,
    options: {
      ...(accessToken !== undefined ? { apiKey: accessToken } : {}),
      ...(options.signal !== undefined ? { signal: options.signal } : {}),
      // The transport reuses `sessionId` as `cascade_id`, so turns thread.
      ...(options.sessionId !== undefined ? { sessionId: options.sessionId } : {}),
      ...(options.maxTokens !== undefined ? { maxTokens: options.maxTokens } : {}),
      ...(options.temperature !== undefined ? { temperature: options.temperature } : {}),
      ...(options.stop !== undefined ? { stopSequences: [...options.stop] } : {}),
      // The chat request must keep the transport's own `connect-go` identity,
      // and the header-less handshake must still carry DSH's attribution: this
      // wrapper fills only headers a request left absent.
      fetch: attributionPreservingFetch,
    },
  }
}

/** The Factory Droid request projection's three positional transport arguments. */
export interface ProjectedFactoryDroidRequest {
  readonly model: OmpFactoryDroidModel
  readonly context: OmpContext
  /**
   * Transport options without the credential. The adapter resolves the token
   * only for a request the projection accepted, then injects `apiKey`.
   */
  readonly options: Omit<OmpFactoryDroidOptions, 'apiKey'> & { readonly apiKey?: string }
}

/**
 * Project one DSH request onto the omp Factory Droid transport's arguments.
 *
 * The transport multiplexes four wire protocols by model **id**, so nothing here
 * chooses a backend: the row's id is the wire decision, made inside the artifact
 * from the bundled KDL registry. The route's tool model is the native DSH loop
 * (plain calls, `toolUse` finish, no exec channel), so `externalToolExecutor` is
 * never sent, and there is no `wireModelId`: the pinned registry exposes no
 * effort ladder for this provider, so a selected effort is refused instead of
 * being guessed.
 *
 * The request knobs the wires carry are forwarded: `maxTokens`, `temperature`
 * and stop sequences reach every family (`StreamOptions`).
 *
 * @param row - catalog row for the requested model.
 * @param options - the assembled DSH request.
 * @param accessToken - bearer token already resolved for this call; omit it to
 *   project before the credential is read.
 * @returns the transport arguments, ready to hand to `streamFactoryDroid`.
 * @throws LlmError with {@link CONTENT_UNSUPPORTED} for content kinds this route
 *   cannot send, and for a system message that is not part of the leading prompt.
 * @throws LlmError with {@link TOOL_ARGUMENTS_INVALID} for a historical tool call
 *   whose arguments are not a JSON object.
 * @throws LlmError with {@link UNSUPPORTED_REASONING_EFFORT} for any selected
 *   effort: the pinned registry declares no effort ladder for these rows.
 */
export function projectFactoryDroidRequest(
  row: FactoryDroidModelRow,
  options: GenerateOptions<string>,
  accessToken?: string,
): ProjectedFactoryDroidRequest {
  if (options.reasoningEffort !== undefined) {
    throw new LlmError(
      `llm-omp-transports: factory-droid model "${row.id}" does not advertise reasoning efforts`,
      UNSUPPORTED_REASONING_EFFORT,
    )
  }
  const context = projectContext(FACTORY_DROID_PROFILE, options)
  return {
    model: { ...row },
    context,
    options: {
      ...(accessToken !== undefined ? { apiKey: accessToken } : {}),
      ...(options.signal !== undefined ? { signal: options.signal } : {}),
      // The transport maps this onto the v4-shaped `x-session-id`.
      ...(options.sessionId !== undefined ? { sessionId: options.sessionId } : {}),
      ...(options.maxTokens !== undefined ? { maxTokens: options.maxTokens } : {}),
      ...(options.temperature !== undefined ? { temperature: options.temperature } : {}),
      ...(options.stop !== undefined ? { stopSequences: [...options.stop] } : {}),
      // The wire keeps its own `factory-cli` identity headers, so attribution is
      // filled only where a request left the header absent.
      fetch: attributionPreservingFetch,
    },
  }
}

/** The GitLab Duo proxy request projection's three positional transport arguments. */
export interface ProjectedGitLabDuoRequest {
  readonly model: OmpGitLabDuoModel
  readonly context: OmpContext
  /**
   * Transport options without the credential. The adapter resolves the token
   * only for a request the projection accepted, then injects `apiKey`.
   */
  readonly options: Omit<OmpGitLabDuoOptions, 'apiKey'> & { readonly apiKey?: string }
}

/**
 * Project one DSH request onto the omp GitLab Duo proxy transport's arguments.
 *
 * The transport owns the route's mechanics: it POSTs for the direct-access token,
 * substitutes `upstreamModelId` for the row id, picks the wire from `apiRoute`,
 * rewrites the base URL to GitLab's gateway and folds the effort into the
 * Anthropic thinking budget. So the projection sends the row (with its full
 * `compat`, which travels to `buildModel` as `compatConfig`), the shared context
 * and the standard stream knobs.
 *
 * A selected effort is forwarded as `reasoning`: this is the one route whose
 * pinned rows declare a reasoning ladder (the Anthropic rows), and the transport
 * refuses an effort the row does not support at the wire level.
 *
 * @param row - catalog row for the requested model.
 * @param options - the assembled DSH request.
 * @param accessToken - GitLab token already resolved for this call; omit it to
 *   project before the credential is read.
 * @returns the transport arguments, ready to hand to `streamGitLabDuo`.
 * @throws LlmError with {@link CONTENT_UNSUPPORTED} for content kinds this route
 *   cannot send, and for a system message that is not part of the leading prompt.
 * @throws LlmError with {@link TOOL_ARGUMENTS_INVALID} for a historical tool call
 *   whose arguments are not a JSON object.
 */
export function projectGitLabDuoRequest(
  row: GitLabDuoModelRow,
  options: GenerateOptions<string>,
  accessToken?: string,
): ProjectedGitLabDuoRequest {
  const context = projectContext(GITLAB_DUO_PROFILE, options)
  return {
    model: { ...row, compat: { ...row.compat } },
    context,
    options: {
      ...(accessToken !== undefined ? { apiKey: accessToken } : {}),
      ...(options.signal !== undefined ? { signal: options.signal } : {}),
      ...(options.sessionId !== undefined ? { sessionId: options.sessionId } : {}),
      ...(options.maxTokens !== undefined ? { maxTokens: options.maxTokens } : {}),
      ...(options.temperature !== undefined ? { temperature: options.temperature } : {}),
      ...(options.reasoningEffort !== undefined ? { reasoning: options.reasoningEffort } : {}),
      // The gateway's headers merge under the caller's, so attribution rides the
      // fill-absent wrapper instead of a caller header.
      fetch: attributionPreservingFetch,
    },
  }
}

/** The GitLab Duo agent request projection's three positional transport arguments. */
export interface ProjectedGitLabDuoAgentRequest {
  readonly model: OmpGitLabDuoAgentModel
  readonly context: OmpContext
  /**
   * Transport options without the credential. The adapter resolves the token
   * only for a request the projection accepted, then injects `apiKey`.
   */
  readonly options: Omit<OmpGitLabDuoWorkflowOptions, 'apiKey'> & { readonly apiKey?: string }
}

/**
 * Project one DSH request onto the omp GitLab Duo Workflow transport's arguments.
 *
 * The transport builds everything the wire needs from the conversation: the
 * inline ambient flow config (system prompt plus a `{{goal}}` slot), the goal
 * transcript, and the `mcpTools`/`preapproved_tools` declaration pair. So this
 * projection's job is the shared context — text, reasoning, tool calls, tool
 * results, the active tool declarations — plus the session and the per-request
 * state map:
 *
 * - **Fresh per-request `providerSessionState`** (plan A6). Reusing a map would
 *   ask the transport to resume a workflow from a previous turn; a fresh one
 *   makes it re-seed a workflow whose goal transcript replays the history, which
 *   is the transport's own correct path when the request id and the parked
 *   pending actions no longer match. Correct, at the cost of server-side replay.
 * - `workflowDefinition` stays at the transport's default (`ambient`); the
 *   projection only sets it when a caller names one.
 * - No `headers` and no `fetch` wrapper: the transport owns its REST and
 *   WebSocket requests, and DSH adds no attribution to them.
 *
 * @param row - catalog row for the requested model.
 * @param options - the assembled DSH request.
 * @param accessToken - GitLab token already resolved for this call; omit it to
 *   project before the credential is read.
 * @returns the transport arguments, ready to hand to `streamGitLabDuoWorkflow`.
 * @throws LlmError with {@link CONTENT_UNSUPPORTED} for content kinds this route
 *   cannot send, and for a system message that is not part of the leading prompt.
 * @throws LlmError with {@link TOOL_ARGUMENTS_INVALID} for a historical tool call
 *   whose arguments are not a JSON object.
 * @throws LlmError with {@link UNSUPPORTED_REASONING_EFFORT} for any selected
 *   effort: the pinned row advertises none.
 */
export function projectGitLabDuoAgentRequest(
  row: GitLabDuoAgentModelRow,
  options: GenerateOptions<string>,
  accessToken?: string,
): ProjectedGitLabDuoAgentRequest {
  if (options.reasoningEffort !== undefined) {
    throw new LlmError(
      `llm-omp-transports: gitlab-duo-agent model "${row.id}" does not advertise reasoning efforts`,
      UNSUPPORTED_REASONING_EFFORT,
    )
  }
  const context = projectContext(GITLAB_DUO_AGENT_PROFILE, options)
  return {
    model: { ...row },
    context,
    options: {
      ...(accessToken !== undefined ? { apiKey: accessToken } : {}),
      ...(options.signal !== undefined ? { signal: options.signal } : {}),
      ...(options.sessionId !== undefined ? { sessionId: options.sessionId } : {}),
      // A fresh map per request: the turn re-seeds a workflow instead of
      // resuming another turn's socket state (plan A6).
      providerSessionState: new Map<string, unknown>(),
    },
  }
}

/** The ACP request projection's three positional transport arguments. */
export interface ProjectedAntigravityCliRequest {
  readonly model: OmpAntigravityCliModel
  readonly context: OmpContext
  readonly options: Omit<OmpAntigravityCliOptions, 'apiKey'> & { readonly apiKey?: string }
}

/**
 * Project one DSH request onto the ACP transport.
 *
 * @remarks
 * The ACP host keeps agy's conversation in the adapter-owned `state` map and
 * resumes a parked tool request on the next stream call, so the projection
 * forwards that map rather than projecting one turn's messages alone. Tool
 * declarations ride the same {@link projectContext} every route uses.
 *
 * @param row - the catalog row the request resolved to.
 * @param profile - the route's identity facts.
 * @param options - the caller's request.
 * @param state - the adapter's per-session ACP state map.
 * @param cwd - the directory agy starts in.
 * @returns the model, context and transport options for one call.
 */
export function projectAntigravityCliRequest(
  row: GoogleModelRow,
  profile: RouteProfile,
  options: GenerateOptions<string>,
  state: Map<string, unknown>,
  cwd: string,
): ProjectedAntigravityCliRequest {
  const context = projectContext(profile, options)
  return {
    model: { api: 'antigravity-acp', provider: 'antigravity-cli', ...row },
    context,
    options: {
      ...(options.signal === undefined ? {} : { signal: options.signal }),
      // Only an effort the row itself advertises is forwarded: the ACP route
      // publishes no ladder of its own, so an unadvertised selection is dropped
      // rather than sent as a wire value agy may not know.
      ...(options.reasoningEffort === undefined || !(row.thinking?.efforts ?? []).includes(String(options.reasoningEffort))
        ? {}
        : { reasoning: String(options.reasoningEffort) }),
      providerSessionState: state,
      cwd,
    },
  }
}

/**
 * Build the transport context both routes share.
 *
 * The system slot, history mapping, tool projection and the typed refusals are
 * identical on both routes; only the route identity inside the projected
 * messages and the error wording differ, so both come from the profile.
 * @param profile - the route being projected.
 * @param options - the assembled DSH request.
 * @returns the context for the transport's second positional argument.
 */
function projectContext(profile: RouteProfile, options: GenerateOptions<string>): OmpContext {
  const tools = projectTools(options, profile)
  const systemPrompt: string[] = []
  if (options.system !== undefined && options.system.length > 0) systemPrompt.push(options.system)
  const messages: OmpHistoryMessage[] = []
  // Tool results carry no name of their own; replay pairs them by call id and
  // needs the declaration's name, so the assistant turn that issued the call
  // supplies it while history is projected in order.
  const toolNames = new Map<string, string>()
  // The transport carries system text only as a prefix (`systemPrompt`), so a
  // system message is accepted while the conversation has not started yet;
  // anything later would have to be moved ahead of user turns to be sent.
  let leading = true
  for (const message of options.messages) {
    if (message.role === 'system') {
      if (!leading) throw misplacedSystem(profile)
      systemPrompt.push(...systemText(message.content, profile))
      continue
    }
    leading = false
    if (message.role === 'user' || message.role === 'developer') {
      const content = plainContent(message.content, message.role, profile)
      // A developer message that carried only tool updates projects to no wire
      // content; emitting an empty turn would add noise the transport replays.
      if (content.length > 0) messages.push({ role: message.role, content, timestamp: 0 })
      continue
    }
    if (message.role === 'assistant') {
      messages.push(historyAssistant(message, toolNames, profile))
      continue
    }
    messages.push(historyToolResult(message, toolNames, profile))
  }

  return {
    ...(systemPrompt.length > 0 ? { systemPrompt } : {}),
    messages,
    ...(tools !== undefined ? { tools } : {}),
  }
}

/**
 * Project the request's active tool declarations onto the transport's MCP tool list.
 *
 * `options.tools` is authoritative: DSH already folds `toolHistory` into it for
 * a route that declares no update mode, and the wire advertises one declaration
 * set per request with no way to replay an update. `deferLoading` is dropped; a
 * deferred tool must be callable from this route's first request or it never
 * becomes usable. Description and parameters travel unchanged.
 * @param options - the assembled request.
 * @param profile - the route being projected.
 * @returns the declarations in request order, or `undefined` when none are active.
 */
function projectTools(options: GenerateOptions<string>, profile: RouteProfile): readonly OmpTool[] | undefined {
  if (options.tools === undefined || options.tools.length === 0) return undefined
  const byName = new Map<string, OmpTool>()
  for (const tool of options.tools) {
    byName.set(tool.name, { name: tool.name, description: tool.description, parameters: tool.parameters })
  }
  return [...byName.values()]
}

/**
 * Refuse a system message that appears after a non-system message.
 *
 * The transport accepts system text only as a `systemPrompt` prefix, so sending
 * a mid-history system message would mean moving it ahead of every user turn —
 * a silent reorder of the conversation the seam has no way to express. DSH does
 * not declare `systemPromptUpdate` for this adapter, so this arrives only from a
 * future producer; fail loudly rather than rewriting the history.
 */
function misplacedSystem(profile: RouteProfile): LlmError {
  return LlmError.fromFailure({
    message: `llm-omp-transports: a system message after a non-system message cannot be projected; the ${profile.provider} transport carries system text only ahead of the conversation`,
    code: CONTENT_UNSUPPORTED,
  })
}

/** Collect a system-role message's text blocks; anything else is unsupported input. */
function systemText(content: readonly ContentBlock[], profile: RouteProfile): string[] {
  return content.map(block => {
    if (block.type !== 'text') throw unsupportedContent(block.type, 'system', profile)
    return block.text
  })
}

/**
 * Map user content to the transport's text-only turn steps.
 *
 * Developer content may also carry `tool-addition` / `tool-removal` blocks,
 * which have no wire representation: the active declarations travel as MCP
 * tool definitions instead, so those blocks are folded out rather than refused.
 */
function plainContent(
  content: readonly ContentBlock[],
  role: 'user' | 'developer',
  profile: RouteProfile,
): OmpContentBlock[] {
  return content.flatMap((block): OmpContentBlock[] => {
    if (block.type === 'text') return [{ type: 'text', text: block.text }]
    if (role === 'developer' && (block.type === 'tool-addition' || block.type === 'tool-removal')) return []
    throw unsupportedContent(block.type, role, profile)
  })
}

/**
 * Map one DSH assistant message to an omp history step.
 *
 * The model id and the transport identity stay the ones that produced the
 * message: the transport trusts `api`/`provider`/`model` when it decides how to
 * replay history, so a turn from another route keeps its real provider, and
 * only history this route produced carries the route identity.
 *
 * Reasoning from another provider is dropped rather than forwarded: the
 * transport replays reasoning only for history it can vouch for.
 *
 * Tool calls keep their provider-issued id so the transport can pair the
 * replayed call with the `toolResult` step that answers it.
 */
function historyAssistant(
  message: DshAssistantMessage,
  toolNames: Map<string, string>,
  profile: RouteProfile,
): OmpAssistantMessage {
  const source = message.source
  const routeSourced = source.provider === profile.provider
  return {
    role: 'assistant',
    content: message.content.flatMap((block): OmpContentBlock[] => {
      if (block.type === 'text') return [{ type: 'text', text: block.text }]
      if (block.type === 'reasoning') return routeSourced ? [{ type: 'thinking', thinking: block.text }] : []
      if (block.type === 'tool-call') {
        toolNames.set(block.id, block.name)
        return [{ type: 'toolCall', id: block.id, name: block.name, arguments: toolArguments(block) }]
      }
      throw unsupportedContent(block.type, 'assistant', profile)
    }),
    model: source.model,
    api: routeSourced ? profile.api : source.provider,
    provider: routeSourced ? profile.provider : source.provider,
    usage: EMPTY_USAGE,
    stopReason: 'stop',
    timestamp: 0,
  }
}

/**
 * Map one DSH `tool` message to the omp result step the transport replays.
 *
 * The name comes from the assistant call carried earlier in the same history;
 * an orphan result (a truncated history) keeps an empty name, which the
 * transport renders as text because nothing pairs it. Non-text result content
 * is refused rather than dropped, like every other non-text block.
 */
function historyToolResult(
  message: ToolResultMessage,
  toolNames: ReadonlyMap<string, string>,
  profile: RouteProfile,
): OmpHistoryMessage {
  return {
    role: 'toolResult',
    toolCallId: message.toolCallId,
    toolName: toolNames.get(message.toolCallId) ?? '',
    content: message.content.map(block => {
      if (block.type !== 'text') throw unsupportedContent(block.type, 'tool', profile)
      return { type: 'text', text: block.text }
    }),
    isError: message.isError === true,
    timestamp: 0,
  }
}

/** Parse a historical tool call's raw JSON arguments into the transport's object shape. */
function toolArguments(block: ToolCallBlock): Readonly<Record<string, unknown>> {
  if (block.arguments.trim().length === 0) return {}
  let value: unknown
  try {
    value = JSON.parse(block.arguments)
  } catch {
    throw invalidToolArguments(`tool call "${block.name}" (${block.id}) carries arguments that are not JSON`)
  }
  if (typeof value !== 'object' || value === null || Array.isArray(value)) {
    throw invalidToolArguments(`tool call "${block.name}" (${block.id}) arguments must be a JSON object`)
  }
  return value as Record<string, unknown>
}

function invalidToolArguments(detail: string): LlmError {
  return LlmError.fromFailure({ message: `llm-omp-transports: ${detail}`, code: TOOL_ARGUMENTS_INVALID })
}

function unsupportedContent(kind: string, role: string, profile: RouteProfile): LlmError {
  return LlmError.fromFailure({
    message: `llm-omp-transports: the ${profile.provider} route carries text, reasoning and tool calls only; ${role} message content block "${kind}" is not supported`,
    code: CONTENT_UNSUPPORTED,
  })
}

/**
 * Translate one omp event stream into DSH chunks.
 *
 * The stream shape is omp's `AssistantMessageEvent` on both routes; the profile
 * supplies the route identity inside messages and the code an unclassified
 * failure falls back to.
 *
 * Known-but-unsupported events (images) throw a typed error; an unknown event
 * kind throws {@link UNKNOWN_EVENT} rather than being skipped. A tool-call
 * lifecycle becomes DSH's `block-start` / `tool-call-delta` / `block-end`
 * sequence, and the turn finishes `tool-calls` whether the transport labelled
 * it `toolUse` or left the default `stop`. An aliased tool name is restored to
 * the DSH one here, so DSH's tool loop sees the tool it declared.
 * @param events - the transport's event stream for one turn.
 * @param signal - caller cancellation; an abort that races a provider error
 *   classifies that error as an aborted finish, as the seam expects.
 * @param profile - the route's facts.
 * @returns chunks ending with `usage` then `finish`.
 * @throws LlmError for unsupported or unrecognized events, a tool-call event
 *   without its call block, and when the source ends without a terminal event.
 */
export async function* projectEvents(
  events: AsyncIterable<OmpAssistantMessageEvent>,
  profile: RouteProfile,
  signal?: AbortSignal,
): AsyncGenerator<StreamChunk> {
  for await (const event of events) {
    switch (event.type) {
      case 'start':
        break
      case 'thinking_start':
        yield { type: 'block-start', index: event.contentIndex, blockType: 'reasoning' }
        break
      case 'thinking_delta':
        yield { type: 'reasoning-delta', index: event.contentIndex, text: event.delta }
        break
      case 'thinking_end':
        yield { type: 'block-end', index: event.contentIndex, block: { type: 'reasoning', text: event.content } }
        break
      case 'text_start':
        yield { type: 'block-start', index: event.contentIndex, blockType: 'text' }
        break
      case 'text_delta':
        yield { type: 'text-delta', index: event.contentIndex, text: event.delta }
        break
      case 'text_end':
        yield { type: 'block-end', index: event.contentIndex, block: { type: 'text', text: event.content } }
        break
      case 'toolcall_start': {
        // Resolve the call now: DSH needs its id on every following delta, and a
        // start without a block would leave a block that can never be closed.
        toolCallOf(event.contentIndex, event.partial, profile)
        yield { type: 'block-start', index: event.contentIndex, blockType: 'tool-call' }
        break
      }
      case 'toolcall_delta': {
        const call = toolCallOf(event.contentIndex, event.partial, profile)
        yield {
          type: 'tool-call-delta',
          index: event.contentIndex,
          id: ToolCallId(call.id),
          name: call.name,
          argumentsDelta: event.delta ?? '',
        }
        break
      }
      case 'toolcall_end': {
        const call = event.toolCall ?? toolCallOf(event.contentIndex, event.partial, profile)
        yield {
          type: 'block-end',
          index: event.contentIndex,
          block: {
            type: 'tool-call',
            id: ToolCallId(call.id),
            name: call.name,
            arguments: JSON.stringify(call.arguments ?? {}),
          },
        }
        break
      }
      case 'image_end':
        throw unsupportedContent('image', 'assistant', profile)
      case 'done':
        yield { type: 'usage', usage: toTokenUsage(event.message.usage) }
        yield doneFinish(event.message, event.reason, profile)
        return
      case 'error':
        yield { type: 'usage', usage: toTokenUsage(event.error.usage) }
        yield errorFinish(event.error, event.reason, signal, profile)
        return
      default: {
        const kind = (event as { type?: unknown }).type
        throw LlmError.fromFailure({
          message: `llm-omp-transports: unrecognized ${profile.provider} event "${String(kind)}"`,
          code: UNKNOWN_EVENT,
        })
      }
    }
  }
  throw new LlmError(`llm-omp-transports: ${profile.provider} event stream ended without done/error`, STREAM_CLOSED)
}

/**
 * Read the tool call one event with `contentIndex` refers to.
 *
 * omp emits `toolcall_start` / `toolcall_delta` with the assembled message as
 * `partial`, whose block at `contentIndex` is the call that was just pushed; an
 * adapter cannot invent the id, so a missing block is a malformed stream rather
 * than something to paper over.
 */
function toolCallOf(
  contentIndex: number,
  partial: OmpAssistantMessage | undefined,
  profile: RouteProfile,
): OmpToolCallBlock {
  const block = partial?.content[contentIndex]
  if (block?.type !== 'toolCall' || typeof block.id !== 'string' || typeof block.name !== 'string') {
    throw LlmError.fromFailure({
      message: `llm-omp-transports: ${profile.provider} tool-call event at index ${contentIndex} carries no call block`,
      code: MALFORMED_TOOL_CALL,
    })
  }
  return block as OmpToolCallBlock
}

/**
 * Map omp's finished message to a DSH finish reason.
 *
 * The transport leaves `stopReason` at its default `stop` for an external
 * handoff — the agent loop, not the provider, decides the turn ends on a tool
 * call — so the assembled content is what identifies a tool-call finish.
 * @param message - the assembled assistant message.
 * @param reason - the terminal event's own reason.
 * @returns the mapped finish chunk.
 * @throws LlmError with {@link UNKNOWN_FINISH} for a reason outside the mapped set.
 */
function doneFinish(
  message: OmpAssistantMessage,
  reason: 'stop' | 'length' | 'toolUse',
  profile: RouteProfile,
): FinishChunk {
  if (reason === 'toolUse') return finishOf('tool-calls')
  if (reason === 'length') return finishOf('max-tokens')
  if (reason === 'stop') {
    if (message.content.some(block => block.type === 'toolCall')) return finishOf('tool-calls')
    if (message.content.length === 0) {
      return finishOf('error', {
        message: `llm-omp-transports: ${profile.provider} model "${message.model}" completed the turn with no content`,
        code: EMPTY_RESPONSE_CODE,
      })
    }
    return finishOf('stop')
  }
  throw LlmError.fromFailure({
    message: `llm-omp-transports: unrecognized ${profile.provider} stop reason "${String(reason)}"`,
    code: UNKNOWN_FINISH,
  })
}

/**
 * Map an in-band transport error to a DSH finish chunk.
 * @param message - the failed assistant message.
 * @param reason - the error event's own reason.
 * @param signal - caller cancellation, which outranks the provider's own verdict.
 */
function errorFinish(
  message: OmpAssistantMessage,
  reason: 'aborted' | 'error',
  signal: AbortSignal | undefined,
  profile: RouteProfile,
): FinishChunk {
  const text = message.errorMessage ?? `${profile.provider} stream error`
  if (signal?.aborted === true || reason === 'aborted') {
    return finishOf('aborted', failureOf(text, ABORTED_CODE, message.errorStatus))
  }
  if (isContextWindowExceededError(text) || /\bCONVERSATION_TOO_LONG\b/.test(text)) {
    return finishOf('error', failureOf(text, CONTEXT_WINDOW_EXCEEDED_CODE, message.errorStatus))
  }
  return finishOf('error', failureOf(text, classifyFailure(text, message.errorStatus, profile), message.errorStatus))
}

/**
 * The terminal chunk for a turn the caller cancelled before it reached the
 * transport; the adapter yields it instead of resolving a credential.
 */
export function abortedFinish(): StreamChunk {
  return finishOf('aborted', failureOf('llm-omp-transports: request aborted before it was sent', ABORTED_CODE, undefined))
}

/** Build one terminal finish chunk. */
function finishOf(kind: 'stop' | 'max-tokens' | 'tool-calls'): FinishChunk
function finishOf(kind: 'error' | 'aborted', failure: LlmFailure): FinishChunk
function finishOf(kind: 'stop' | 'max-tokens' | 'tool-calls' | 'error' | 'aborted', failure?: LlmFailure): FinishChunk {
  if (kind === 'error' || kind === 'aborted') {
    if (failure === undefined) throw new Error('llm-omp-transports: an error finish requires a failure')
    return { type: 'finish', reason: { kind, failure } }
  }
  return { type: 'finish', reason: { kind } }
}

/** Build a failure record, omitting an absent HTTP status. */
function failureOf(message: string, code: string, status: number | undefined): LlmFailure {
  return {
    message,
    code,
    ...(status !== undefined && Number.isInteger(status) && status > 0 ? { status } : {}),
  }
}

/**
 * Classify a transport failure into the seam's provider-neutral code vocabulary.
 *
 * omp's provider error names arrive in the message, and the transport also
 * records the HTTP status it
 * derived. Status wins because it is the transport's own classification; the
 * profile supplies the unclassified fallback.
 */
function classifyFailure(message: string, status: number | undefined, profile: RouteProfile): string {
  if (status === 401 || status === 403) return 'AUTH'
  if (status === 404) return 'NOT_FOUND'
  if (status === 429) return 'RATE_LIMIT'
  if (status !== undefined && status >= 500) return 'SERVER'
  if (status === 400 || status === 413) return 'INVALID_REQUEST'
  if (/\bRESOURCE_EXHAUSTED\b|\bRATE_LIMITED\b|\bGENERIC_RATE_LIMIT_EXCEEDED\b/.test(message)) return 'RATE_LIMIT'
  if (/\bNOT_FOUND\b|\bFILE_NOT_FOUND\b/.test(message)) return 'NOT_FOUND'
  if (/\bUNAUTHORIZED\b|\bBAD_USER_API_KEY\b/.test(message)) return 'AUTH'
  if (/\bPROVIDER_ERROR\b|\bINTERNAL\b|\bNETWORK_ERROR\b/.test(message)) return 'SERVER'
  return profile.fallbackErrorCode
}

/**
 * Map omp usage to the seam's disjoint counters.
 *
 * `input` is already uncached by the transport (it subtracts cache
 * reads and writes from the prompt total), cache fields appear only when non-zero
 * (omp reports zeros, not absence), and the aggregate total is derived from the
 * disjoint buckets so a mid-turn estimate that omitted cache tokens cannot
 * understate it.
 */
function toTokenUsage(usage: OmpUsage): TokenUsage {
  const { input, output, cacheRead, cacheWrite } = usage
  return {
    inputTokens: input,
    outputTokens: output,
    totalTokens: input + output + cacheRead + cacheWrite,
    ...(cacheRead > 0 ? { cacheReadTokens: cacheRead } : {}),
    ...(cacheWrite > 0 ? { cacheWriteTokens: cacheWrite } : {}),
    ...(usage.reasoningTokens !== undefined && usage.reasoningTokens > 0
      ? { reasoningTokens: usage.reasoningTokens }
      : {}),
  }
}
