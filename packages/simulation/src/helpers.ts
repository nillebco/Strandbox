import type { Me } from "@strandbox/core";
import { generateDevice, generateIdentity } from "@strandbox/crypto";
import { type MemoryAdapter, MemoryCloud } from "@strandbox/storage-memory";

export interface Actor {
  name: string;
  adapter: MemoryAdapter;
  me: Me;
}
export async function actor(cloud: MemoryCloud, name: string): Promise<Actor> {
  const adapter = cloud.addAccount({ accountId: `acct-${name}`, email: `${name}@example.com` });
  return { name, adapter, me: { identity: await generateIdentity(), device: generateDevice() } };
}
export { MemoryCloud };
