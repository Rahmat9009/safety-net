export interface ExternalEffectIntent {
  effectKey: string;
  kind: string;
  payloadDigest: string;
}

export interface ExternalEffectReceipt {
  effectKey: string;
  remoteId: string;
  reconciled: boolean;
  attemptCount: number;
}

export interface ExternalEffectAdapter {
  findExisting(effectKey: string): Promise<string | undefined>;
  create(intent: ExternalEffectIntent): Promise<string>;
}

export interface LocalEffectStore {
  get(effectKey: string): ExternalEffectReceipt | undefined;
  save(receipt: ExternalEffectReceipt): void;
}

export async function executeIdempotentEffect(
  intent: ExternalEffectIntent,
  store: LocalEffectStore,
  adapter: ExternalEffectAdapter,
): Promise<ExternalEffectReceipt> {
  const existingReceipt = store.get(intent.effectKey);
  if (existingReceipt) {
    return existingReceipt;
  }

  const remoteId = await adapter.findExisting(intent.effectKey);
  if (remoteId) {
    const receipt: ExternalEffectReceipt = {
      effectKey: intent.effectKey,
      remoteId,
      reconciled: true,
      attemptCount: 1,
    };
    store.save(receipt);
    return receipt;
  }

  const createdId = await adapter.create(intent);
  const receipt: ExternalEffectReceipt = {
    effectKey: intent.effectKey,
    remoteId: createdId,
    reconciled: false,
    attemptCount: 1,
  };
  store.save(receipt);
  return receipt;
}
