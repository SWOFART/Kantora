import { readFileSync, writeFileSync } from 'node:fs';
import { dirname, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import {
  AccountId,
  Client,
  PrivateKey,
  TopicCreateTransaction,
  TopicId,
  TopicMessageSubmitTransaction,
} from '@hiero-ledger/sdk';
import {
  parseAgentIdentityDirectory,
  type AgentIdentityDirectoryConfig,
} from '@kantora/contracts/agent-identity';
import { loadManifestFromPath } from '../config.mts';
import { createAgentDirectory } from '../identity/agent-directory.mts';

const CURRENT_DIR = dirname(fileURLToPath(import.meta.url));
const REPO_ROOT = resolve(CURRENT_DIR, '..', '..', '..', '..');

function parseOperatorKey(raw: string): PrivateKey {
  const trimmed = raw.trim();
  if (/^30(?:2[ce]|30)/i.test(trimmed)) {
    return PrivateKey.fromStringDer(trimmed);
  }
  if (/^(0x)?[0-9a-f]{64}$/i.test(trimmed)) {
    return PrivateKey.fromStringECDSA(trimmed.replace(/^0x/i, ''));
  }
  return PrivateKey.fromStringED25519(trimmed);
}

async function main(): Promise<void> {
  const dryRun = process.argv.includes('--dry-run');
  const identityOnly = process.argv.includes('--identity-only');
  const identitiesPath = resolve(REPO_ROOT, 'deployments/agent-identities.json');
  const manifestPath = resolve(REPO_ROOT, 'deployments/hedera-testnet.manifest.json');
  const rootDomain = process.env.ENS_ROOT_DOMAIN?.trim() || undefined;

  const directoryConfig = parseAgentIdentityDirectory(
    JSON.parse(readFileSync(identitiesPath, 'utf8')) as unknown,
  );
  const manifest = loadManifestFromPath(manifestPath);
  const stagingUrl = process.env.PUBLIC_STAGING_URL?.trim() || manifest.stagingUrl;
  const directory = createAgentDirectory({
    directory: directoryConfig,
    manifest,
    stagingUrl,
    ...(rootDomain === undefined ? {} : { rootDomainOverride: rootDomain }),
  });

  const agents = directory.listActive().filter((agent) => !identityOnly || agent.role === 'research');
  if (agents.length === 0) {
    throw new Error('No active agent identity to publish');
  }
  const uaidByName = new Map(agents.map((agent) => [agent.ensName, agent.hcs14.uaid]));
  const uaidForEntry = (entry: AgentIdentityDirectoryConfig['agents'][number]) => uaidByName.get(
    entry.subnameLabel === null ? directory.rootDomain : `${entry.subnameLabel}.${directory.rootDomain}`,
  );
  const hcs14Profile = {
    p: 'hcs-14',
    op: 'register',
    registry: directoryConfig.hcs14Registry,
    network: `hedera:${manifest.network}`,
    rootDomain: directory.rootDomain,
    stagingUrl,
    agents: agents.map((agent) => ({
      ensName: agent.ensName,
      role: agent.role,
      uaid: agent.hcs14.uaid,
      capabilities: agent.capabilities,
      endpoint: agent.endpoints.baseUrl,
      hederaAccountId: agent.bindings.accountId,
    })),
    publishedAt: new Date().toISOString(),
  };

  if (dryRun) {
    console.log(
      JSON.stringify(
        {
          ok: true,
          mode: 'dry-run',
          plannedTopics: [
            ...(!identityOnly ? [{ purpose: 'decision-attestations (#12)', memo: 'kantora:testnet:decision-audit:v1' }] : []),
            { purpose: 'hcs14-agent-identity (#13)', memo: 'kantora:testnet:hcs14-identity:v1' },
          ],
          hcs14RegistrationPayload: hcs14Profile,
        },
        null,
        2,
      ),
    );
    return;
  }

  const operatorIdRaw = process.env.HEDERA_OPERATOR_ID?.trim();
  const operatorKeyRaw = process.env.HEDERA_OPERATOR_KEY?.trim();
  if (!operatorIdRaw || !operatorKeyRaw) {
    throw new Error(
      'Missing HEDERA_OPERATOR_ID or HEDERA_OPERATOR_KEY. Provide funded Hedera testnet operator credentials or pass --dry-run.',
    );
  }

  const operatorId = AccountId.fromString(operatorIdRaw);
  const operatorKey = parseOperatorKey(operatorKeyRaw);
  const client = Client.forTestnet().setOperator(operatorId, operatorKey);

  try {
    let decisionTopicId: string | undefined;
    if (!identityOnly) {
      const decisionTopicTx = await new TopicCreateTransaction()
        .setTopicMemo('kantora:testnet:decision-audit:v1')
        .setSubmitKey(operatorKey.publicKey)
        .execute(client);
      decisionTopicId = (await decisionTopicTx.getReceipt(client)).topicId?.toString();
      if (!decisionTopicId) {
        throw new Error('Failed to create decision audit HCS topic');
      }
    }

    const existing = process.env.KANTORA_HCS14_TOPIC_ID?.trim();
    let identityTopicId = existing ? TopicId.fromString(existing).toString() : undefined;
    if (identityTopicId === undefined) {
      const identityTopicTx = await new TopicCreateTransaction()
        .setTopicMemo('kantora:testnet:hcs14-identity:v1')
        .setSubmitKey(operatorKey.publicKey)
        .execute(client);
      identityTopicId = (await identityTopicTx.getReceipt(client)).topicId?.toString();
    }
    if (identityTopicId === undefined) {
      throw new Error('Failed to create HCS-14 identity topic');
    }
    console.error(`HCS-14 topic: ${identityTopicId}`);

    const submitTx = await new TopicMessageSubmitTransaction()
      .setTopicId(identityTopicId)
      .setMessage(JSON.stringify(hcs14Profile))
      .execute(client);
    const submitReceipt = await submitTx.getReceipt(client);
    const sequenceNumber = submitReceipt.topicSequenceNumber?.toString();
    if (!sequenceNumber) {
      throw new Error(`Missing sequence number for ${submitTx.transactionId.toString()}`);
    }

    const updated: AgentIdentityDirectoryConfig = {
      ...directoryConfig,
      agents: directoryConfig.agents.map((entry) => {
        const registeredUaid = uaidForEntry(entry);
        return registeredUaid === undefined ? entry : {
          ...entry,
          hcs14TopicId: identityTopicId,
          hcs14SequenceNumber: sequenceNumber,
          hcs14RegisteredUaid: registeredUaid,
        };
      }),
    };
    writeFileSync(identitiesPath, `${JSON.stringify(updated, null, 2)}\n`, 'utf8');

    console.log(
      JSON.stringify(
        {
          ok: true,
          network: 'hedera-testnet',
          decisionAuditTopicId: decisionTopicId,
          hcs14TopicId: identityTopicId,
          hcs14SequenceNumber: sequenceNumber,
          mirrorMessageUrl: `https://testnet.mirrornode.hedera.com/api/v1/topics/${identityTopicId}/messages/${sequenceNumber}`,
          updatedIdentitiesFile: 'deployments/agent-identities.json',
          envHints: {
            KANTORA_HCS_TOPIC_ID: decisionTopicId,
            KANTORA_HCS_PAYER_ID: operatorIdRaw,
            KANTORA_HCS14_TOPIC_ID: identityTopicId,
            KANTORA_HCS14_SEQUENCE: sequenceNumber,
          },
        },
        null,
        2,
      ),
    );
  } finally {
    client.close();
  }
}

main().catch((error: unknown) => {
  const message = error instanceof Error ? error.message : String(error);
  console.error(JSON.stringify({ ok: false, error: message }));
  process.exitCode = 1;
});
