import { credentialRef } from '@deepseek-ai/dsh-credentials'
import { defineTool } from '@deepseek-ai/dsh-tools'
import { TypertRemoteService } from '@deepseek-ai/dsh-typert-protocol'
import { RelayError } from './src/host/api.js'
import { Config, rpc } from './src/host/contracts.js'
import { createRuntime } from './src/host/runtime.js'
import { registerBusinessTools } from './src/host/tools.js'

export { Config }
export const inject = ['tools', 'commands', 'typert', 'sessionController', 'agents']
const namespace = 'agentRelay'
const packageName = '@local/dsh-agent-relay'
const reference = credentialRef('AGENT_RELAY_TOKEN')
const endpoints = Object.entries(rpc)
const root = new Set(['getConfig', 'saveConfig', 'testConnection', 'saveCredential'])

class AgentRelayController extends TypertRemoteService {
  constructor(ctx, runtime) {
    super(ctx, namespace)
    this.runtime = runtime
  }
}

for (const [method] of endpoints) {
  Object.defineProperty(AgentRelayController.prototype, method, { configurable: true, async value(request, signal) {
    if (this.ctx.invocation?.peer?.principal?.kind !== 'owner') return { outcome: 'error', code: 'owner_required' }
    try {
      signal.throwIfAborted()
      if (root.has(method)) return this.runtime.ok(await this.runtime.settings[method](request, signal))
      const agent = await this.runtime.resolveAgent(request.sessionId, signal)
      return this.runtime.ok(await this.runtime.session[method](request, signal, agent))
    } catch (error) {
      signal.throwIfAborted()
      return { outcome: 'error', code: error instanceof RelayError ? error.code : 'operation_failed' }
    }
  } })
}

const codec = (method, kind, schema) => ({ mode: 'strict', typeSymbol: packageName + '#' + method + kind, create: () => schema })

export function apply(ctx, config) {
  const runtime = createRuntime(ctx, config, reference)
  ctx.plugin(AgentRelayController, runtime)
  ctx.effect(() => ctx.typert.register({
    package: packageName, face: 'host', schemas: [],
    model: { services: [{ key: namespace, exportName: 'AgentRelayController', tags: [], types: [],
      members: endpoints.map(([method]) => ({ kind: 'method', name: method,
        signature: method + '(request: object, signal: AbortSignal): Promise<object>' })) }], events: [], objects: [] },
    invocations: endpoints.map(([method, schema]) => ({
      id: packageName + ':' + namespace + '/' + method, service: namespace, namespace, method,
      invocation: { kind: 'direct' }, parameters: [{ name: 'request', wire: 'request', source: 'json',
        codec: codec(method, 'Request', schema.request) }],
      cancellation: { parameter: 'signal' }, result: codec(method, 'Result', schema.result),
    })),
  }))
  registerBusinessTools(ctx, runtime, defineTool)
}
