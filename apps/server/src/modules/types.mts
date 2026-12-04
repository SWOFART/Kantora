import type { Pool } from 'pg';
import type { HederaDeploymentManifest } from '@kantora/contracts/deployment-manifest';

export interface ModuleTickContext {
  pool: Pool;
  manifest: HederaDeploymentManifest;
  operatorPaused: boolean;
  now: Date;
}

export interface ModuleStatus {
  name: 'research' | 'trader' | 'treasury';
  state: 'ready' | 'paused' | 'degraded';
  lastTickAt: string;
  details: Record<string, string | number | boolean | null>;
}

export interface RuntimeModule {
  readonly name: 'research' | 'trader' | 'treasury';
  tick(context: ModuleTickContext): Promise<ModuleStatus>;
}
