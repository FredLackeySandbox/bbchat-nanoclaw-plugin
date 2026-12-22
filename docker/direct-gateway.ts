/**
 * Minimal pass-through GatewayProvider for container-native NanoClaw Docker
 * deployments where each agent runs in its own isolated container with
 * outbound OpenRouter access rather than an external OneCLI/IronProxy gateway.
 */
import { registerGatewayProvider } from './gateway-provider-registry.js';

registerGatewayProvider({
  kind: 'direct',
  agentSkills: [],
  sessions: {
    async ensure() {
      return {
        contribution: {
          networkAccess: {
            endpoint: process.env.OPENROUTER_BASE_URL || 'https://openrouter.ai',
            target: { kind: 'host' },
          },
        },
      };
    },
  },
  approvals: {
    async subscribe(_decide, signal) {
      if (signal.aborted) return;
      await new Promise<void>((resolve) => {
        signal.addEventListener('abort', () => resolve(), { once: true });
      });
    },
  },
});
