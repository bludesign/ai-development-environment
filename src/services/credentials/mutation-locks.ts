// External backends cannot participate in the Prisma transaction that owns their metadata.
// Queue overlapping IDs across every CredentialService instance until external writes, the
// metadata transaction, and any rollback have all completed.
const credentialMutationTails = new Map<string, Promise<void>>();

// Only track IDs while readers are active. Queuing a mutation ends the current
// group immediately, even if it finishes before an older Vault GET settles.
const readGroups = new Map<string, { readers: number }>();

export async function withCredentialRead<T>(
  ids: string[],
  read: (isCurrent: () => boolean) => Promise<T>,
): Promise<T> {
  // Check all IDs again after waiting. A new write may have queued on
  // another ID while the first one was busy.
  while (true) {
    const pending = ids
      .map((id) => credentialMutationTails.get(id))
      .filter(Boolean);
    if (!pending.length) break;
    await Promise.all(pending);
  }

  const groups = ids.map((id) => {
    const group = readGroups.get(id) ?? { readers: 0 };
    readGroups.set(id, group);
    group.readers++;
    return { id, group };
  });
  const isCurrent = () =>
    groups.every(({ id, group }) => readGroups.get(id) === group);
  try {
    return await read(isCurrent);
  } finally {
    for (const { id, group } of groups) {
      if (--group.readers === 0 && readGroups.get(id) === group)
        readGroups.delete(id);
    }
  }
}

export async function withCredentialMutationLocks<T>(
  ids: string[],
  operation: () => Promise<T>,
): Promise<T> {
  const keys = [...new Set(ids)].sort();
  if (!keys.length) return operation();

  const predecessors = keys.flatMap((key) => {
    const predecessor = credentialMutationTails.get(key);
    return predecessor ? [predecessor] : [];
  });
  let release!: () => void;
  const tail = new Promise<void>((resolve) => {
    release = resolve;
  });
  for (const key of keys) {
    readGroups.delete(key);
    credentialMutationTails.set(key, tail);
  }

  await Promise.all(predecessors);
  try {
    return await operation();
  } finally {
    release();
    for (const key of keys) {
      if (credentialMutationTails.get(key) === tail) {
        credentialMutationTails.delete(key);
      }
    }
  }
}
